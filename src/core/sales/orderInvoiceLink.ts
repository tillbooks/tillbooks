/**
 * D235 W0 (US-D03.9, rows use-invoice-release and inv-edit-guard): THE ONE CHOKEPOINT between a D03 order line
 * and the A10 document lines that bill it. Every path that can change what an order line has billed calls here,
 * and nothing else writes `so_line.invoiced_qty` or an order's invoicing status:
 *  - `salesOrderInvoice` writes the link rows of a new draft and refreshes (`refreshOrderLines`);
 *  - A10's draft delete and cancel refresh after the document is gone or cancelled (`refreshForDocument`);
 *  - A10's draft line rewrite keeps each link on the line of the same order line (`captureLinks`, `repointLinks`);
 *  - A11's issue runs the guard (`orderIssueGuard`) and records an accepted deviation (`recordOrderOverride`);
 *  - A13's credit note links the order lines it names, negatively (`linkCreditLines`), and releases them once
 *    it is issued (choice 5: a cancellation releases the whole invoice, a credit releases what it names).
 *
 * THE DERIVATION. The invoiced quantity of a line is read from LIVE link rows only: the document exists and is
 * not cancelled, and its line still exists. An invoice counts as a draft already (so two drafts can never bill
 * one quantity twice); a credit note counts only once issued (a draft Gutschrift releases nothing).
 *  - `so_line.invoiced_qty` caches the COMMITTED quantity (drafts and issued, minus issued credits): the
 *    remainder `sales_order_invoice` may still bill is `delivered_qty - invoiced_qty`;
 *  - the order reaches `invoiced` only through ISSUED invoices (minus issued credits), and falls back to the
 *    derived delivery status the moment that quantity is released.
 *
 * Posts nothing, mints no entry (D03 opens no posting path, P3). §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import type { SoStatus } from './salesOrderEnums.js';
import { getSetting } from '../settings/index.js';
import { normalRateBpOn } from '../vat/rateEras.js';
import { NORMAL_RATE_BP } from '../vat/enums.js';
import type { SoLineRow } from './salesOrders.js';
import { bookToday } from '../time/day.js';
import { moveStatus } from '../customization/process/statusDoor.js';
import { NOTHING, addExact, ceilMilli, convertedPrice, exactInUnit, floorMilli, isMore, lessExact, priceRounded, sameFactor, valueOf, whole } from './unitMath.js';
import type { ConvertedPrice, Exact, UnitOf } from './unitMath.js';
import { eraOf, heldByNote, standingByNote } from './orderSupplyDates.js';
import { ownPrice, sourceAgreed, storedAgreed, type AgreedPrice, type PricedRow } from './agreedPrice.js';
import { lineGross, nextPart } from './lineAmount.js';
import { givenBackSql } from './creditLine.js';
import { agreedValue, layParts, partDeviations, quotedDiscountDiffers, type HeldParts, type SaidOfPart } from './orderDiscount.js';

/** D235 W1 (US-D03.26, inv-policy): the workspace key naming what an order line may bill. */
export const INVOICING_POLICY_SETTING = 'sales_orders.invoicing_policy';

/** `delivered` (default, today): a line bills what was delivered. `ordered`: a line bills what was ordered. */
export function invoicingPolicy(ctx: WorkspaceContext): 'delivered' | 'ordered' {
  return getSetting<string>(ctx, INVOICING_POLICY_SETTING) === 'ordered' ? 'ordered' : 'delivered';
}

/**
 * D235 critic M2 (coordinator, 24.11.2026, D172): the VAT a shipping or packing charge takes when its goods carry
 * more than one code. `order_goods_ratio` (default): split across the ORDER's goods by net ratio, as the order
 * confirmation shows it. `normal_rate`: the whole charge at the normal rate. A human-only money key.
 */
export const SHIPPING_VAT_SPLIT_SETTING = 'sales_orders.shipping_vat_split';

export function shippingVatSplit(ctx: WorkspaceContext): 'order_goods_ratio' | 'normal_rate' {
  return getSetting<string>(ctx, SHIPPING_VAT_SPLIT_SETTING) === 'normal_rate' ? 'normal_rate' : 'order_goods_ratio';
}

/** The workspace's active output code at the normal rate on `day` (`UST81` today), else null. §H-TENANT. */
export function normalRateCode(ctx: WorkspaceContext, day: string): string | null {
  const bp = normalRateBpOn(day) ?? NORMAL_RATE_BP;
  const row = ctx.store.db
    .prepare("SELECT code FROM tax_code WHERE workspace_id = ? AND kind = 'output' AND active = 1 AND rate_bp = ? ORDER BY code LIMIT 1")
    .get(ctx.workspaceId, bp) as { code: string } | undefined;
  return row?.code ?? null;
}

/**
 * THE ONE CEILING of what an order line may bill in total (US-D03.26): its delivered quantity under `delivered`,
 * its ordered quantity under `ordered`. `sales_order_invoice`, the issue guard, the list's `toInvoice` and the
 * Studio's Rechnung button all read it here, so the guard is Σ billed ≤ ceiling everywhere at once.
 */
export function billableCeiling(policy: 'delivered' | 'ordered', line: { qty: number; delivered_qty: number }): number {
  return policy === 'ordered' ? line.qty : line.delivered_qty;
}

/** D235 W1 (US-D03.24, ord-shipping): the workspace key naming which invoice bills a charge line. */
export const SHIPPING_BILLED_ON_SETTING = 'sales_orders.shipping_billed_on';

/**
 * D235 W1 (US-D03.24, ord-shipping; re-cut after critic FAIL 3, D03 §11): which VAT codes a charge line takes
 * (MWSTG Art. 19 Abs. 4: an ancillary supply shares the treatment of the main supply). The charge is split over the
 * codes of the ORDER's goods in proportion to their net amounts (`splitCharge`); one code takes it whole;
 * `sales_orders.shipping_vat_split = normal_rate` bills a charge whose goods mix codes whole at the normal rate.
 * Splitting in proportion across rates is PARTIAL law (the ESTV practice allows it). The weights and the normal code
 * every caller splits with: the order's totals (`orderChargeParts`) and the rule (`ruleChargePlan`).
 */
function orderChargeWeights(ctx: WorkspaceContext, lines: readonly SoLineRow[]): { weights: Map<string, number>; normal: string | null } {
  const weights = new Map<string, number>();
  for (const l of lines) {
    if (isChargeLine(l)) continue;
    weights.set(l.tax_code ?? '', (weights.get(l.tax_code ?? '') ?? 0) + agreedValue(l, whole(l.qty)));
  }
  const mixed = [...weights.keys()].filter((k) => k !== '').length > 1;
  const normal = mixed && shippingVatSplit(ctx) === 'normal_rate' ? normalRateCode(ctx, bookToday(ctx)) : null;
  return { weights, normal };
}

/**
 * Every charge line of an order split whole over its codes, as one invoice of all of it would bill it: what the
 * order's totals and the Auftragsbestätigung show (`orderTotalsOf`). The same split as the rule's allocation.
 */
export function orderChargeParts(ctx: WorkspaceContext, lines: readonly SoLineRow[]): ChargePart[] {
  const { weights, normal } = orderChargeWeights(ctx, lines);
  return lines.filter((l) => isChargeLine(l)).flatMap((c) =>
    splitCharge(weights, normal, c.qty, c.unit_price_rappen).map((x) => ({
      line: c,
      qty: x.qty,
      taxCode: x.code || null,
      ...(x.split ? { unitPriceMinor: priceForAmount(x.qty, x.amount, c.unit_price_rappen) } : {}),
    })),
  );
}

/** One code's slice of a charge: its quantity and amount, and whether it is one part of a split across codes. */
interface ChargeSlice {
  code: string;
  qty: number;
  amount: number;
  split: boolean;
}

/**
 * Split `qty` thousandths of a charge (and its amount) over the codes of `weights` by largest remainder: the
 * quantity in thousandths, then the amount in Rappen over the codes that got a quantity, a deterministic tie-break on
 * the code, so the parts add up to the charge exactly (critic m2). `normal` (the normal-rate code under
 * `shipping_vat_split = normal_rate` with mixed goods) takes it whole; one code takes it whole.
 */
function splitCharge(weights: ReadonlyMap<string, number>, normal: string | null, qty: number, price: number): ChargeSlice[] {
  const net = (q: number) => lineGross(q, price);
  if (normal !== null) return [{ code: normal, qty, amount: net(qty), split: false }];
  const codes = [...weights.entries()].filter(([, amount]) => amount > 0).sort((a, b) => a[0].localeCompare(b[0]));
  const weightNet = codes.reduce((n, [, amount]) => n + amount, 0);
  if (codes.length <= 1 || weightNet <= 0) {
    return [{ code: (codes[0] ?? [...weights.entries()][0])?.[0] ?? '', qty, amount: net(qty), split: false }];
  }
  const exact = codes.map(([code, amount]) => ({ code, raw: (qty * amount) / weightNet }));
  const parts = exact.map((e) => ({ code: e.code, qty: Math.floor(e.raw), rest: e.raw - Math.floor(e.raw) }));
  let left = qty - parts.reduce((n, p) => n + p.qty, 0);
  for (const p of [...parts].sort((a, b) => b.rest - a.rest || a.code.localeCompare(b.code))) {
    if (left <= 0) break;
    p.qty += 1;
    left -= 1;
  }
  const live = parts.filter((p) => p.qty > 0);
  const amount = net(qty);
  const liveWeight = live.reduce((n, p) => n + (weights.get(p.code) ?? 0), 0);
  const shares = live.map((p) => {
    const raw = liveWeight > 0 ? (amount * (weights.get(p.code) ?? 0)) / liveWeight : amount / live.length;
    return { part: p, amount: Math.floor(raw), rest: raw - Math.floor(raw) };
  });
  let cents = amount - shares.reduce((n, x) => n + x.amount, 0);
  for (const x of [...shares].sort((a, b) => b.rest - a.rest || a.part.code.localeCompare(b.part.code))) {
    if (cents <= 0) break;
    x.amount += 1;
    cents -= 1;
  }
  return shares.map((x) => ({ code: x.part.code, qty: x.part.qty, amount: x.amount, split: true }));
}

/** One part of a charge line on an invoice: its quantity, code and, when split across codes, its own unit price. */
export interface ChargePart {
  line: SoLineRow;
  qty: number;
  taxCode: string | null;
  unitPriceMinor?: number;
}

/**
 * The integer unit price at which `qtyMilli` bills exactly `amount` Rappen (A10's line total rounds half away from
 * zero), the charge's own price when it already does. A part of at most one unit always has one; for a larger part
 * the nearest price is taken.
 */
function priceForAmount(qtyMilli: number, amount: number, chargePrice: number): number {
  const total = (price: number) => lineGross(qtyMilli, price);
  if (total(chargePrice) === amount) return chargePrice;
  const near = Math.round((amount * 1000) / qtyMilli);
  for (const d of [0, -1, 1, -2, 2]) if (total(near + d) === amount) return near + d;
  return near;
}

/** D235 W1 (US-D03.24): a charge line (shipping, packing), from a resolved input or a stored row. */
export function isChargeLine(l: { ancillary?: boolean | number | null | undefined }): boolean {
  return l.ancillary === true || l.ancillary === 1;
}

/**
 * THE ONE CHARGE RULE (D235 re-critic MAJOR 1; re-cut after critic FAIL 3, D03 §11): the parts every charge line of
 * an order bills on an invoice of `goodsNow`. `sales_order_invoice` drafts its charge parts with it, and the issue
 * guard calls it AGAIN with the order as it stands without that invoice (`linesWithout`, `excludeDocumentId`) and
 * compares the draft with the answer by equality (`chargeDeviations`), so plan and check are one computation and
 * cannot drift. `requested` names a quantity for a charge (`sales_order_invoice lines[]`; the guard passes the drafted
 * one): that part of what the allocation leaves open, per code by each code's gap, capped at the gaps.
 *
 * THE ALLOCATION is fixed from the order: the charge's billable quantity split over the ORDER's goods codes by net
 * ratio (quantity in thousandths and amount in Rappen, largest remainder, `splitCharge`), or whole at the normal
 * rate under `shipping_vat_split = normal_rate`. Each invoice bills, per code, that allocation minus what is LIVE on
 * that code (`liveChargeByCode`: draft and issued invoices minus issued credit notes, cancelled ones out), quantity
 * and amount, so a credit of one code's part is billed again on that code only (critic C1). Under `each_invoice` the
 * allocation of a code is due in the share its goods are billed (the goods of that code, all goods when the charge
 * sits on one code), whole once they are complete. The open quantity is never re-ratioed.
 *
 * A code whose live quantity exceeds its allocation (the order was edited after an invoice, a code overridden at
 * issue) is never auto-credited: the charge bills nothing more and the code is answered in `over`, which the guard
 * reports as a deviation (`field: 'chargeAllocation'`), cleared by a credit note or the audited `overrideReason`.
 * `alsoLeftOff` plans a charge without goods beside it that nobody named (`chargeDays.ts` asks what is open).
 */
export function ruleChargePlan(
  ctx: WorkspaceContext,
  lines: readonly SoLineRow[],
  goodsNow: readonly { line: SoLineRow; qty: number | Exact }[],
  requested: ReadonlyMap<string, number> = new Map(),
  excludeDocumentId?: string,
  alsoLeftOff = false,
): { parts: ChargePart[]; over: ChargeOverAllocation[] } {
  const parts: ChargePart[] = [];
  const over: ChargeOverAllocation[] = [];
  const charges = lines.filter((l) => isChargeLine(l));
  if (charges.length === 0) return { parts, over };
  const mode = getSetting<string>(ctx, SHIPPING_BILLED_ON_SETTING) === 'each_invoice' ? 'each_invoice' : 'first_invoice';
  const policy = invoicingPolicy(ctx);
  const goods = lines.filter((l) => !isChargeLine(l));
  const { weights, normal } = orderChargeWeights(ctx, lines);
  // Exactly, never by the rounded thousandths of `invoiced_qty`: the share of a charge is money.
  const billed = new Map(goods.map((l) => [l.id, billedExact(ctx, l.id, { excludeDocumentId })]));
  for (const g of goodsNow) if (billed.has(g.line.id)) billed.set(g.line.id, addExact(billed.get(g.line.id) as Exact, typeof g.qty === 'number' ? whole(g.qty) : g.qty));
  // Alone, a charge is billed only once goods of the order are, and only when it was billed before and is free again or
  // when it is named: one a person left off on purpose is not offered by itself.
  if (goodsNow.length === 0 && ![...billed.values()].some((b) => isMore(b, NOTHING))) return { parts, over };
  const billedOf = (l: SoLineRow): Exact => {
    const b = billed.get(l.id) ?? NOTHING;
    return isMore(b, whole(l.qty)) ? whole(l.qty) : b;
  };
  for (const c of charges) {
    if (goodsNow.length === 0 && !alsoLeftOff && !requested.has(c.id) && !cameFree(ctx, c)) continue;
    const price = c.unit_price_rappen;
    const allocation = splitCharge(weights, normal, billableCeiling(policy, c), price);
    const live = liveChargeByCode(ctx, c.id, excludeDocumentId);
    const allocated = new Map(allocation.map((a) => [a.code, a]));
    const exceeded = [...live].filter(([code, v]) => v.qty > (allocated.get(code)?.qty ?? 0));
    if (exceeded.length > 0) {
      for (const [code, v] of exceeded) over.push({ soLineId: c.id, taxCode: code || null, allocatedQty: allocated.get(code)?.qty ?? 0, liveQty: v.qty });
      continue;
    }
    const own: ChargePart[] = [];
    for (const a of allocation) {
      let dueQty = a.qty;
      let dueAmount = a.amount;
      if (mode === 'each_invoice') {
        const basket = allocation.length === 1 ? goods : goods.filter((l) => (l.tax_code ?? '') === a.code);
        const total = basket.reduce((n, l) => n + agreedValue(l, whole(l.qty)), 0);
        const done = basket.reduce((n, l) => n + agreedValue(l, billedOf(l)), 0);
        if (total > 0 && !basket.every((l) => !isMore(whole(l.qty), billedOf(l)))) {
          dueQty = Math.round((a.qty * done) / total);
          // Critic r4 MAJOR 1: the amount follows the quantity, rounded once from it; the share that reaches the
          // allocation's quantity is its whole amount, so a code's last part always closes it Rappen exact.
          dueAmount = dueQty === a.qty ? a.amount : Math.round((a.amount * dueQty) / a.qty);
        }
      }
      const was = live.get(a.code) ?? { qty: 0, amount: 0 };
      const qty = dueQty - was.qty;
      if (qty <= 0) continue;
      const amount = dueAmount - was.amount;
      own.push(partOf(c, qty, amount, a.code));
    }
    const want = requested.get(c.id);
    if (want === undefined || want === own.reduce((n, p) => n + p.qty, 0)) {
      parts.push(...own);
      continue;
    }
    // A NAMED quantity (`sales_order_invoice lines[]`, or a draft billing another quantity than the rule's): that
    // part of what the allocation still leaves open, per code in proportion to each code's gap (allocation minus
    // live), capped at the gaps; never a re-ratio over the goods.
    const gaps = allocation
      .map((a) => ({ code: a.code, qty: a.qty - (live.get(a.code)?.qty ?? 0), amount: a.amount - (live.get(a.code)?.amount ?? 0) }))
      .filter((g) => g.qty > 0);
    const open = gaps.reduce((n, g) => n + g.qty, 0);
    const take = Math.min(want, open);
    if (take <= 0) continue;
    const shares = gaps.map((g) => ({ g, qty: Math.floor((take * g.qty) / open), rest: (take * g.qty) / open - Math.floor((take * g.qty) / open) }));
    let left = take - shares.reduce((n, x) => n + x.qty, 0);
    for (const x of [...shares].sort((p, q) => q.rest - p.rest || p.g.code.localeCompare(q.g.code))) {
      if (left <= 0) break;
      x.qty += 1;
      left -= 1;
    }
    for (const x of shares) {
      if (x.qty <= 0) continue;
      parts.push(partOf(c, x.qty, x.qty === x.g.qty ? x.g.amount : Math.round((x.g.amount * x.qty) / x.g.qty), x.g.code));
    }
  }
  return { parts, over };
}

/** One charge part: its own price only when the charge's price does not give its amount (critic m2). */
export function partOf(c: SoLineRow, qty: number, amount: number, code: string): ChargePart {
  const price = c.unit_price_rappen;
  return {
    line: c,
    qty,
    taxCode: code || null,
    ...(lineGross(qty, price) === amount ? {} : { unitPriceMinor: priceForAmount(qty, amount, price) }),
  };
}

/** A charge code live above its allocation (D03 §11 re-cut, edge case a): reported by the guard, never auto-credited. */
export interface ChargeOverAllocation {
  soLineId: string;
  taxCode: string | null;
  allocatedQty: number;
  liveQty: number;
}

/**
 * Whether a charge was billed, came free (an issued credit note, an issued invoice cancelled) and no invoice made since left
 * it off: only then it is billed alone without being named. §H-TENANT.
 */
const cameFree = (ctx: WorkspaceContext, charge: SoLineRow): boolean =>
  ctx.store.db
    .prepare(
      `SELECT 1 FROM so_line_invoice l
         JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
         JOIN document_status_history h ON h.workspace_id = d.workspace_id AND h.document_id = d.id
              AND h.to_status = CASE d.type WHEN 'credit_note' THEN 'issued' ELSE 'cancelled' END
        WHERE l.workspace_id = ? AND l.so_line_id = ? AND d.status <> CASE d.type WHEN 'credit_note' THEN 'cancelled' ELSE '' END
          AND (d.type = 'credit_note' OR EXISTS (SELECT 1 FROM document_status_history i WHERE i.workspace_id = d.workspace_id AND i.document_id = d.id AND i.to_status = 'issued'))
          AND h.rowid > COALESCE((SELECT MAX(first) FROM (
                SELECT MIN(m.rowid) AS first FROM document o JOIN document_status_history m ON m.workspace_id = o.workspace_id AND m.document_id = o.id
                 WHERE o.workspace_id = l.workspace_id AND o.type = 'invoice' AND o.status <> 'cancelled'
                   AND EXISTS (SELECT 1 FROM so_line_invoice g JOIN so_line gl ON gl.workspace_id = g.workspace_id AND gl.id = g.so_line_id
                                WHERE g.workspace_id = o.workspace_id AND g.invoice_id = o.id AND gl.sales_order_id = ?)
                   AND NOT EXISTS (SELECT 1 FROM so_line_invoice c WHERE c.workspace_id = o.workspace_id AND c.invoice_id = o.id AND c.so_line_id = l.so_line_id)
                 GROUP BY o.id)), 0)
        LIMIT 1`,
    )
    .get(ctx.workspaceId, charge.id, charge.sales_order_id) !== undefined;

/** The parts of `ruleChargePlan`: what `sales_order_invoice` drafts. */
export function ruleChargeParts(
  ctx: WorkspaceContext,
  lines: readonly SoLineRow[],
  goodsNow: readonly { line: SoLineRow; qty: number }[],
  requested: ReadonlyMap<string, number> = new Map(),
  excludeDocumentId?: string,
): ChargePart[] {
  return ruleChargePlan(ctx, lines, goodsNow, requested, excludeDocumentId).parts;
}

/**
 * What of one charge line is live per VAT code on the other documents (the LIVE filter: draft and issued invoices,
 * minus issued credit notes; a cancelled document does not count), quantity and amount. §H-TENANT.
 */
function liveChargeByCode(ctx: WorkspaceContext, soLineId: string, excludeDocumentId?: string): Map<string, { qty: number; amount: number }> {
  const select = `SELECT COALESCE(dl.tax_code, '') AS code, COALESCE(SUM(l.qty), 0) AS qty,
         COALESCE(SUM(CASE WHEN d.type = 'credit_note' THEN -${givenBackSql('dl')} ELSE dl.line_total_minor END), 0) AS amount ${LIVE}`;
  const rows = (excludeDocumentId === undefined
    ? ctx.store.db.prepare(`${select} GROUP BY COALESCE(dl.tax_code, '')`).all(ctx.workspaceId, soLineId)
    : ctx.store.db.prepare(`${select} AND l.invoice_id <> ? GROUP BY COALESCE(dl.tax_code, '')`).all(ctx.workspaceId, soLineId, excludeDocumentId)) as {
    code: string;
    qty: number;
    amount: number;
  }[];
  return new Map(rows.filter((r) => r.qty !== 0 || r.amount !== 0).map((r) => [r.code, { qty: r.qty, amount: r.amount }]));
}

/** Whether something of a charge came free after a draft was made: a credit note was issued or an invoice cancelled. §H-TENANT. */
const chargeFreedSince = (ctx: WorkspaceContext, soLineId: string, draftId: string): boolean =>
  ctx.store.db
    .prepare(
      `SELECT 1 FROM so_line_invoice l
         JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
         JOIN document_status_history h ON h.workspace_id = d.workspace_id AND h.document_id = d.id
              AND h.to_status = CASE d.type WHEN 'credit_note' THEN 'issued' ELSE 'cancelled' END
        WHERE l.workspace_id = ? AND l.so_line_id = ? AND l.invoice_id <> ?
          AND h.rowid > (SELECT MIN(m.rowid) FROM document_status_history m WHERE m.workspace_id = l.workspace_id AND m.document_id = ?)
        LIMIT 1`,
    )
    .get(ctx.workspaceId, soLineId, draftId, draftId) !== undefined;

/** An order's lines as they stand without one document: each line's committed quantity from the OTHER live documents. */
function linesWithout(ctx: WorkspaceContext, orderId: string, documentId: string): SoLineRow[] {
  const lines = ctx.store.db
    .prepare('SELECT * FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort')
    .all(ctx.workspaceId, orderId) as SoLineRow[];
  return lines.map((l) => ({ ...l, invoiced_qty: committedQty(ctx, l.id, documentId) }));
}

/** What an invoice line bills of its order line, in the order line's unit, exactly. */
const guardExact = (r: GuardRow): Exact =>
  exactInUnit({ quantityMilli: r.quantity_milli, itemId: r.item_id, unitNum: r.unit_num, unitDen: r.unit_den }, { itemId: r.so_item_id, unitNum: r.so_unit_num, unitDen: r.so_unit_den });

/** One linked invoice line, as the issue guard reads it. */
interface GuardRow {
  so_line_id: string;
  invoice_line_id: string;
  position: number;
  quantity_milli: number;
  unit_price_minor: number;
  line_total_minor: number;
  tax_code: string | null;
  item_id: string | null;
  unit: string | null;
  unit_num: number | null;
  unit_den: number | null;
  agreed_price_minor: number | null;
  agreed_unit: string | null;
  agreed_unit_num: number | null;
  agreed_unit_den: number | null;
  so_item_id: string | null;
  so_unit: string | null;
  so_unit_num: number | null;
  so_unit_den: number | null;
  sales_order_id: string;
  currency: string;
  so_currency: string;
  so_qty: number;
  so_ancillary: number | null;
  /** The Lieferscheine the line rests on, and the day it states. */
  deliveries: string | null;
  stated_day: string | null;
  delivered_qty: number;
  unit_price_rappen: number;
  so_tax_code: string | null;
}

/**
 * D235 re-critic MAJOR 1: judge every charge of the invoice's orders by EQUALITY with the rule. Per order charge
 * line and per VAT code, the draft's quantity and amount must equal what `ruleChargeParts` plans for this invoice's
 * goods; then a part whose price differs from the order's only carries the plan's rounding (audited at issue, critic
 * m2). Another code, another split, an extra, missing or relabelled part, or a charge where the plan has none is a
 * deviation (`overrideReason`). Never a property of the draft (a code set, a sum within a Rappen): that was FAIL 2.
 */
function chargeDeviations(ctx: WorkspaceContext, invoiceId: string, rows: readonly GuardRow[]): { deviations: OrderDeviation[]; rounded: ChargeRounding[] } {
  const deviations: OrderDeviation[] = [];
  const rounded: ChargeRounding[] = [];
  type Sum = { qty: number; amount: number; position: number };
  const add = (m: Map<string, Sum>, code: string | null, qty: number, amount: number, position: number) => {
    const k = code ?? '';
    const was = m.get(k);
    m.set(k, { qty: (was?.qty ?? 0) + qty, amount: (was?.amount ?? 0) + amount, position: was?.position ?? position });
  };
  for (const orderId of new Set(rows.map((r) => r.sales_order_id))) {
    const lines = linesWithout(ctx, orderId, invoiceId);
    const byId = new Map(lines.map((l) => [l.id, l]));
    const goodsQty = new Map<string, Exact>();
    for (const r of rows) {
      if (r.sales_order_id !== orderId || r.so_ancillary === 1) continue;
      goodsQty.set(r.so_line_id, addExact(goodsQty.get(r.so_line_id) ?? NOTHING, guardExact(r)));
    }
    // Exactly, so the last part of a line completes its charge in any unit.
    const goodsNow = [...goodsQty].flatMap(([id, qty]) => {
      const line = byId.get(id);
      return line === undefined ? [] : [{ line, qty }];
    });
    // A charge drafted at another quantity than the rule's is judged as that NAMED quantity (D03 §11): the same
    // function plans what that quantity bills per code, so only its split and amounts can deviate.
    const drafted = new Map<string, number>();
    for (const r of rows) {
      if (r.sales_order_id === orderId && r.so_ancillary === 1) drafted.set(r.so_line_id, (drafted.get(r.so_line_id) ?? 0) + r.quantity_milli);
    }
    const { parts: plan, over } = ruleChargePlan(ctx, lines, goodsNow, drafted, invoiceId);
    // D03 §11 re-cut (a): a code live above its allocation is a deviation, never auto-credited.
    for (const o of over) {
      const at = rows.find((r) => r.so_line_id === o.soLineId)?.position ?? rows.find((r) => r.sales_order_id === orderId)?.position ?? 0;
      deviations.push({ position: at, soLineId: o.soLineId, field: 'chargeAllocation', order: o.allocatedQty, invoice: o.liveQty, taxCode: o.taxCode });
    }
    for (const charge of lines.filter((l) => isChargeLine(l))) {
      const expected = new Map<string, Sum>();
      for (const p of plan.filter((x) => x.line.id === charge.id)) {
        add(expected, p.taxCode, p.qty, lineGross(p.qty, p.unitPriceMinor ?? charge.unit_price_rappen), 0);
      }
      const parts = rows.filter((r) => r.so_line_id === charge.id);
      const drafted = new Map<string, Sum>();
      for (const r of parts) add(drafted, r.tax_code, r.quantity_milli, r.line_total_minor, r.position);
      const before = deviations.length;
      const firstPosition = parts[0]?.position ?? 0;
      const codeOf = (k: string) => (k === '' ? null : k);
      const planned = [...expected.keys()].map(codeOf).join(', ') || null;
      for (const [k, d] of drafted) {
        const e = expected.get(k);
        if (e === undefined) {
          deviations.push({ position: d.position, soLineId: charge.id, field: 'taxCode', order: planned, invoice: codeOf(k) });
        } else if (d.qty !== e.qty) {
          deviations.push({ position: d.position, soLineId: charge.id, field: 'quantityMilli', order: e.qty, invoice: d.qty });
        } else if (d.amount !== e.amount) {
          deviations.push({ position: d.position, soLineId: charge.id, field: 'amountMinor', order: e.amount, invoice: d.amount });
        }
      }
      // A charge that came free is billed with the next invoice or alone, so a draft from before that without it is no error.
      // A draft that bills a part of it is judged as a whole.
      const freed = parts.length === 0 && chargeFreedSince(ctx, charge.id, invoiceId);
      for (const [k, e] of expected) {
        if (!drafted.has(k) && !freed) deviations.push({ position: firstPosition, soLineId: charge.id, field: 'quantityMilli', order: e.qty, invoice: 0, taxCode: codeOf(k) });
      }
      if (deviations.length > before) continue;
      for (const r of parts) {
        if (r.unit_price_minor !== r.unit_price_rappen) {
          rounded.push({ position: r.position, soLineId: r.so_line_id, invoiceLineId: r.invoice_line_id, orderUnitPrice: r.unit_price_rappen, partAmount: r.line_total_minor });
        }
      }
    }
  }
  return { deviations, rounded };
}

/** The order an invoice was made from (US-D03.18, use-origin): its id, number and payment terms, else undefined. */
export function orderOfDocument(
  ctx: WorkspaceContext,
  documentId: string,
): { id: string; number: string; paymentTermsDays: number | null } | undefined {
  const row = ctx.store.db
    .prepare(
      `SELECT so.id, so.number, so.payment_terms_days FROM so_line_invoice l
         JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
         JOIN sales_order so ON so.workspace_id = sl.workspace_id AND so.id = sl.sales_order_id
         JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
        WHERE l.workspace_id = ? AND l.invoice_id = ? AND d.type = 'invoice'
        ORDER BY l.created_at, l.rowid LIMIT 1`,
    )
    .get(ctx.workspaceId, documentId) as { id: string; number: string; payment_terms_days: number | null } | undefined;
  return row === undefined ? undefined : { id: row.id, number: row.number, paymentTermsDays: row.payment_terms_days };
}

/**
 * The live link rows: the document exists and is not cancelled, its line exists, a credit counts once issued. A link is
 * live because it is there, never because its `qty` is above zero: 2 pieces of a pallet of 2400 are 0 thousandths of it.
 * Whether it bills or takes back is its document's type.
 */
export const LIVE = `FROM so_line_invoice l
  JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
  JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.invoice_id AND dl.id = l.invoice_line_id
 WHERE l.workspace_id = ? AND l.so_line_id = ? AND d.status <> 'cancelled' AND (d.type = 'invoice' OR d.status <> 'draft')`;

/**
 * What live links bill of an order line, in its own unit and exactly. A line in the order's unit counts what its link
 * holds. A line in another unit counts from its own quantity: thousandths rounded one by one would let a box of 144
 * be billed as 145 pieces, or leave its last piece open for ever.
 */
export function billedExact(ctx: WorkspaceContext, soLineId: string, only: { excludeDocumentId?: string | undefined; onlyDocumentId?: string; issued?: boolean } = {}): Exact {
  const order = ctx.store.db.prepare('SELECT item_id AS itemId, unit_num AS unitNum, unit_den AS unitDen FROM so_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, soLineId) as UnitLine | undefined;
  if (order === undefined) return NOTHING;
  const rows = ctx.store.db
    .prepare(`SELECT l.qty, d.type = 'credit_note' AS credit, dl.quantity_milli AS quantityMilli, dl.item_id AS itemId, dl.unit_num AS unitNum, dl.unit_den AS unitDen ${LIVE} AND l.invoice_id ${only.onlyDocumentId === undefined ? '<>' : '='} ?${only.issued === true ? " AND d.status <> 'draft'" : ''}`)
    .all(ctx.workspaceId, soLineId, only.onlyDocumentId ?? only.excludeDocumentId ?? '') as LinkQty[];
  return sumLinks(rows, order);
}

/** One live link with the line that bills it. `credit`: 1 on the link of a credit note, which takes back. */
export type LinkQty = UnitLine & { qty: number; credit: number; quantityMilli: number };

/** The links of one order line added up exactly: the link of a credit note takes its line's quantity back. */
export function sumLinks(rows: readonly LinkQty[], order: UnitLine): Exact {
  const sum = rows.reduce((n, r) => addExact(n, sameFactor(r, order) ? whole(r.qty) : exactInUnit({ ...r, quantityMilli: r.credit === 1 ? -r.quantityMilli : r.quantityMilli }, order)), NOTHING);
  return sum.num < 0n ? NOTHING : sum;
}

/** The committed quantity of an order line (drafts and issued invoices, minus issued credits), optionally without one document. */
export function committedQty(ctx: WorkspaceContext, soLineId: string, excludeDocumentId?: string): number {
  return floorMilli(billedExact(ctx, soLineId, { excludeDocumentId }));
}

/**
 * The least whole thousandths that hold what is committed: below it an order line's quantity never falls, or the part
 * of a thousandth that is billed would be more than the line has.
 */
export function committedAtLeast(ctx: WorkspaceContext, soLineId: string): number {
  return ceilMilli(billedExact(ctx, soLineId));
}

/** The quantity of an order line billed by ISSUED invoices, minus issued credits: what `invoiced` means. */
export function issuedQty(ctx: WorkspaceContext, soLineId: string): number {
  return floorMilli(billedExact(ctx, soLineId, { issued: true }));
}

/** The quantity fields the derivation reads. */
export interface DerivableLine {
  id: string;
  qty: number;
  delivered_qty: number;
  invoiced_qty: number;
}

/**
 * The single status derivation (Pattern P7): a pure function of the lines. `invoiced` wins when every line is
 * fully billed by an issued invoice (`issued`, defaulting to the cached column for a caller with no store);
 * `delivered` when every line is fully delivered; `partially_delivered` when some has shipped; `confirmed`
 * when nothing has. Never returns `draft` or `cancelled` (those are commanded, not derived).
 */
export function deriveStatus(lines: readonly DerivableLine[], issued?: (line: DerivableLine) => number): SoStatus {
  if (lines.length === 0) return 'confirmed';
  const billed = issued ?? ((l: DerivableLine) => l.invoiced_qty);
  // D235 W1 (US-D03.26): under `ordered` a line may be billed before it ships; `invoiced` still needs it delivered.
  if (lines.every((l) => billed(l) >= l.qty && l.delivered_qty >= l.qty)) return 'invoiced';
  if (lines.every((l) => l.delivered_qty >= l.qty)) return 'delivered';
  return lines.some((l) => l.delivered_qty > 0) ? 'partially_delivered' : 'confirmed';
}

/** Commanded states the derivation never moves: a draft is not yet in fulfilment, a cancelled order is over. */
const COMMANDED: ReadonlySet<string> = new Set(['draft', 'cancelled']);

/** Re-derive one order's status from its lines and the issued quantities, within the caller's transaction. */
export function refreshOrderStatus(ctx: WorkspaceContext, orderId: string): SoStatus | undefined {
  const order = ctx.store.db
    .prepare('SELECT status FROM sales_order WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, orderId) as { status: SoStatus } | undefined;
  if (order === undefined) return undefined;
  if (COMMANDED.has(order.status)) return order.status;
  const lines = ctx.store.db
    .prepare('SELECT id, qty, delivered_qty, invoiced_qty FROM so_line WHERE workspace_id = ? AND sales_order_id = ?')
    .all(ctx.workspaceId, orderId) as DerivableLine[];
  const status = deriveStatus(lines, (l) => issuedQty(ctx, l.id));
  // K6: the derived status through the one status door (a derived move).
  if (status !== order.status) moveStatus(ctx, { family: 'sales_order', id: orderId, from: order.status, to: status, derived: true });
  return status;
}

/** Re-cache each line's committed quantity and re-derive the status of every order they belong to. */
export function refreshOrderLines(ctx: WorkspaceContext, soLineIds: readonly string[]): void {
  const orders = new Set<string>();
  const update = ctx.store.db.prepare('UPDATE so_line SET invoiced_qty = ? WHERE workspace_id = ? AND id = ?');
  const orderOf = ctx.store.db.prepare('SELECT sales_order_id FROM so_line WHERE workspace_id = ? AND id = ?');
  for (const id of new Set(soLineIds)) {
    const row = orderOf.get(ctx.workspaceId, id) as { sales_order_id: string } | undefined;
    if (row === undefined) continue;
    update.run(committedQty(ctx, id), ctx.workspaceId, id);
    orders.add(row.sales_order_id);
  }
  for (const orderId of orders) refreshOrderStatus(ctx, orderId);
}

/** The order lines a document is linked to (an invoice billing them, or a credit releasing them). */
function linkedLines(ctx: WorkspaceContext, documentId: string): string[] {
  return (
    ctx.store.db
      .prepare('SELECT DISTINCT so_line_id FROM so_line_invoice WHERE workspace_id = ? AND invoice_id = ?')
      .all(ctx.workspaceId, documentId) as { so_line_id: string }[]
  ).map((r) => r.so_line_id);
}

/** True when the document bills or releases any order line. */
export function hasOrderLinks(ctx: WorkspaceContext, documentId: string): boolean {
  return (
    ctx.store.db.prepare('SELECT 1 FROM so_line_invoice WHERE workspace_id = ? AND invoice_id = ? LIMIT 1').get(ctx.workspaceId, documentId) !==
    undefined
  );
}

/**
 * After a document changed state (a draft deleted, an invoice or credit issued or cancelled): refresh every
 * order line it is linked to. The link rows of a deleted draft are dropped first, since nothing they point at
 * exists any more; the rows of a cancelled document stay as history and stop counting by the LIVE filter.
 */
export function refreshForDocument(ctx: WorkspaceContext, documentId: string): void {
  const lines = linkedLines(ctx, documentId);
  if (lines.length === 0) return;
  const exists = ctx.store.db.prepare('SELECT 1 FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) !== undefined;
  if (!exists) ctx.store.db.prepare('DELETE FROM so_line_invoice WHERE workspace_id = ? AND invoice_id = ?').run(ctx.workspaceId, documentId);
  refreshOrderLines(ctx, lines);
}

/** A line as far as its unit goes: the article and the factor to the stock unit (R1; none: the stock unit). */
type UnitLine = UnitOf;

/** What a link may hold above the exact rest of its line, in thousandths of the order's unit (`settleRounded`). */
const ROUNDED_AT_MOST = 10;

/**
 * What `quantityMilli` of a document line is in the unit of its order line: 2 boxes of 12 on an order in pieces are 24.
 * A link counts in the order's unit, because every sum over it is held against the order line. Not exact (10 pieces on an
 * order in boxes of 12) is rounded down, never up: a line then never bills more than the order allows by rounding.
 * Another article has no common unit: its number stands as it is, and the issue names the article.
 */
export function inOrderUnit(line: UnitLine & { quantityMilli: number }, order: UnitLine): { milli: number; exact: boolean } {
  const exact = exactInUnit(line, order);
  return { milli: floorMilli(exact), exact: exact.den === 1n };
}

/** Whether a link holds what its line bills, the thousandths a rounded conversion leaves open included. */
export function linkHolds(linkMilli: number, line: UnitLine & { quantityMilli: number }, order: UnitLine): boolean {
  const { milli, exact } = inOrderUnit(line, order);
  return exact ? linkMilli === milli : linkMilli >= milli && linkMilli <= milli + ROUNDED_AT_MOST;
}

/**
 * Each link row of a draft with the identity of the line it points at (position, item, description), read before
 * the lines are rewritten (D235 critic B1: a link follows its ORDER LINE, never a bare position).
 */
export type CapturedLinks = { id: string; soLineId: string; qty: number; lineId: string; position: number; itemId: string | null; description: string | null }[];

export function captureLinks(ctx: WorkspaceContext, documentId: string): CapturedLinks {
  return (
    ctx.store.db
      .prepare(
        `SELECT l.id, l.so_line_id AS soLineId, l.qty, dl.id AS lineId, dl.position, dl.item_id AS itemId, dl.description FROM so_line_invoice l
           JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.id = l.invoice_line_id
          WHERE l.workspace_id = ? AND l.invoice_id = ?
          ORDER BY dl.position, l.rowid`,
      )
      .all(ctx.workspaceId, documentId) as CapturedLinks
  );
}

/**
 * The order lines a draft line rewrite names explicitly (`lines[n].soLineId`), a pure read before the write: each
 * must be an order line this draft already bills, named at most as many times as the draft has links for it (a
 * charge split over two codes has two, D235 re-critic MINOR 1), else `invalid_input` on `lines[n].soLineId`. A
 * rewrite never ADDS an order link (only `sales_order_invoice` mints them).
 */
export function validateRewriteLinks(captured: CapturedLinks, named: readonly (string | undefined)[]): Result | null {
  const links = new Map<string, number>();
  for (const c of captured) links.set(c.soLineId, (links.get(c.soLineId) ?? 0) + 1);
  for (let index = 0; index < named.length; index++) {
    const id = named[index];
    if (id === undefined) continue;
    const left = typeof id === 'string' ? (links.get(id) ?? 0) : 0;
    if (left <= 0) {
      return err('invalid_input', { field: `lines[${index}].soLineId`, soLineId: id, reason: 'not an order line this draft bills, or named more often than it has links' });
    }
    links.set(id, left - 1);
  }
  return null;
}

/**
 * Which sent line each link lands on, by index; pure, so the save asks it BEFORE it writes and the write uses the same
 * answer. `lineIds[n]` is the id line n keeps, undefined for a new line (`draftLineMatch.ts` decided that).
 *
 *  1. A line naming its order line (`soLineId`) keeps its own link of it.
 *  2. Any other line naming it takes a link whose line is gone, or whose line itself names another order line.
 *  3. Every other link stays with its line.
 *
 * A line that names an order line whose every link stays on a line that is still there is a CONFLICT: moving the link
 * would leave that line billing the order without it, and the order would offer the quantity again.
 */
export function placeLinks(captured: CapturedLinks, lineIds: readonly (string | undefined)[], named: readonly (string | undefined)[]): { at: Map<string, number>; conflict?: { index: number; keeper: number; soLineId: string } } {
  const at = new Map<string, number>();
  const claimed = new Set<number>();
  const lineOf = (link: CapturedLinks[number]): number => lineIds.indexOf(link.lineId);
  const stays = (link: CapturedLinks[number]): boolean => lineOf(link) >= 0 && named[lineOf(link)] === undefined;
  for (const own of [true, false]) {
    for (let index = 0; index < lineIds.length; index++) {
      const id = named[index];
      if (id === undefined || claimed.has(index)) continue;
      const link = captured.find((c) => c.soLineId === id && !at.has(c.id) && (own ? lineOf(c) === index : !stays(c)));
      if (link !== undefined) {
        at.set(link.id, index);
        claimed.add(index);
      } else if (!own) {
        const kept = captured.find((c) => c.soLineId === id && stays(c));
        if (kept !== undefined) return { at, conflict: { index, keeper: lineOf(kept), soLineId: id } };
      }
    }
  }
  for (const link of captured) if (!at.has(link.id) && stays(link)) at.set(link.id, lineOf(link));
  return { at };
}

/** The refusal of `placeLinks`' conflict: a line that bills an order line and stays keeps it. */
export function linkConflict(lineIds: readonly (string | undefined)[], conflict: { index: number; keeper: number; soLineId: string }): Result {
  return err('invalid_input', {
    field: `lines[${conflict.index}].soLineId`,
    soLineId: conflict.soLineId,
    billedOn: { lineId: lineIds[conflict.keeper], position: conflict.keeper + 1 },
    reason: 'another line of this draft bills this order line and stays, and a line that bills it and stays keeps it: give that line the whole quantity, or lower it and bill the rest from the order. Nothing was changed.',
  });
}

/** What a save opened again at the order: order lines this draft no longer bills, and those it bills with less than before. */
export interface OpenedOrderLines {
  released: string[];
  reduced: { soLineId: string; fromMilli: number; toMilli: number }[];
}

/**
 * After a draft's lines were rewritten, each link follows ITS LINE, never a position (D235 critic B1, `placeLinks`). A line
 * that keeps its link may say anything, the issue guard judges the difference (`orderIssueGuard`). A link without a line
 * is dropped. The kept link takes its line's quantity in the order's unit (`inOrderUnit`), so the draft commits what it
 * bills. What the order offers again is answered, and only that: two parts of a charge put on one line open nothing.
 * D04.3a: `parts` lays the parts of the order lines with a discount again and gives their lines the discount of them.
 */
export function repointLinks(ctx: WorkspaceContext, documentId: string, captured: CapturedLinks, named: readonly (string | undefined)[] = [], parts?: { held: HeldParts; said: (lineId: string) => SaidOfPart }): OpenedOrderLines {
  if (captured.length === 0) return { released: [], reduced: [] };
  const lines = ctx.store.db
    .prepare('SELECT id, quantity_milli AS quantityMilli, item_id AS itemId, unit_num AS unitNum, unit_den AS unitDen FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(ctx.workspaceId, documentId) as (UnitLine & { id: string; quantityMilli: number })[];
  const orderLine = ctx.store.db.prepare('SELECT qty, item_id AS itemId, unit_num AS unitNum, unit_den AS unitDen FROM so_line WHERE workspace_id = ? AND id = ?');
  const repoint = ctx.store.db.prepare('UPDATE so_line_invoice SET invoice_line_id = ?, qty = ? WHERE workspace_id = ? AND id = ?');
  const drop = ctx.store.db.prepare('DELETE FROM so_line_invoice WHERE workspace_id = ? AND id = ?');
  const { at } = placeLinks(captured, lines.map((l) => l.id), named);
  const sums = new Map<string, { fromMilli: number; toMilli: number; kept: number }>();
  for (const soLineId of new Set(captured.map((c) => c.soLineId))) {
    const order = orderLine.get(ctx.workspaceId, soLineId) as UnitLine & { qty: number };
    const own = captured.filter((c) => c.soLineId === soLineId);
    const placed = own.flatMap((link) => {
      const line = lines[at.get(link.id) ?? -1];
      return line === undefined ? [] : [{ link, line, ...inOrderUnit(line, order) }];
    });
    for (const link of own) if (!at.has(link.id)) drop.run(ctx.workspaceId, link.id);
    settleRounded(ctx, documentId, soLineId, order.qty, placed);
    for (const p of placed) repoint.run(p.line.id, p.milli, ctx.workspaceId, p.link.id);
    sums.set(soLineId, { fromMilli: own.reduce((n, l) => n + l.qty, 0), toMilli: placed.reduce((n, p) => n + p.milli, 0), kept: placed.length });
  }
  if (parts !== undefined && parts.held.size > 0) layParts(ctx, documentId, parts.held, parts.said);
  refreshOrderLines(ctx, captured.map((c) => c.soLineId));
  const fell = [...sums].filter(([, s]) => s.toMilli < s.fromMilli);
  return {
    // A link is a row: 2 pieces of a pallet of 2400 are 0 thousandths of it and are told as much as any other.
    released: [...sums].filter(([, s]) => s.kept === 0).map(([soLineId]) => soLineId),
    reduced: fell.filter(([, s]) => s.kept > 0).map(([soLineId, { fromMilli, toMilli }]) => ({ soLineId, fromMilli, toMilli })),
  };
}

/**
 * Lines whose conversion was rounded down leave thousandths of the order line open although together they bill all of it
 * (three times 8 pieces of 2 boxes of 12: 666 each). When no more is open than rounding can have left, the last such line
 * takes it: the order offers nothing nobody can deliver.
 */
function settleRounded(ctx: WorkspaceContext, documentId: string, soLineId: string, orderedMilli: number, placed: { milli: number; exact: boolean }[]): void {
  const last = [...placed].reverse().find((p) => !p.exact);
  if (last === undefined) return;
  const links = ctx.store.db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(l.qty), 0) AS held ${LIVE} AND l.invoice_id <> ?`).get(ctx.workspaceId, soLineId, documentId) as { n: number; held: number };
  const open = orderedMilli - Math.max(0, links.held) - placed.reduce((n, p) => n + p.milli, 0);
  if (open > 0 && open <= Math.min(ROUNDED_AT_MOST, links.n + placed.length)) last.milli += open;
}

/** One invoice line that differs from what was agreed: from its order line, or from the price of the quote it came from. */
export interface OrderDeviation {
  position: number;
  /** Null on a line that bills no order line; `lineId` names it then. */
  soLineId: string | null;
  lineId?: string;
  /** Where the price was agreed when it was not on an order line: the source document's type, else `line`. */
  agreedOn?: string;
  field: 'unitPriceMinor' | 'discount' | 'currency' | 'taxCode' | 'itemId' | 'quantityMilli' | 'amountMinor' | 'chargeAllocation' | 'deliveryNote';
  order: number | string | null;
  invoice: number | string | null;
  /** A charge part the rule plans and the draft lacks, or a code live above its allocation (`chargeAllocation`, order:
   *  the allocated quantity, invoice: the live one): the code (D235 re-critic MAJOR 1, D03 §11 re-cut). */
  taxCode?: string | null;
}

/**
 * The Lieferschein a charge line took its day from, when none of that day stands any more: what it states is a day on which
 * no goods of the order left. Null when one stands, or when a person gave the line another day.
 */
function goneNote(ctx: WorkspaceContext, r: Pick<GuardRow, 'deliveries' | 'stated_day' | 'sales_order_id'>): string | null {
  const DAY = 'COALESCE(dn.shipped_on, substr(dn.issued_at, 1, 10))';
  const read = ctx.store.db.prepare(`SELECT dn.number, ${DAY} AS day FROM delivery_note dn WHERE dn.workspace_id = ? AND dn.id = ?`);
  const own = (r.deliveries === null ? [] : (JSON.parse(r.deliveries) as [string, number][]))
    .map(([id]) => read.get(ctx.workspaceId, id) as { number: string; day: string | null } | undefined)
    .find((n) => n !== undefined && n.day === r.stated_day);
  if (own === undefined) return null;
  const stands = ctx.store.db
    .prepare(
      `SELECT 1 FROM delivery_note dn JOIN dn_line dl ON dl.workspace_id = dn.workspace_id AND dl.delivery_note_id = dn.id
         JOIN so_line sl ON sl.workspace_id = dl.workspace_id AND sl.id = dl.so_line_id
        WHERE dn.workspace_id = ? AND sl.sales_order_id = ? AND dn.status = 'issued' AND dl.return_movement_id IS NULL AND ${DAY} = ? LIMIT 1`,
    )
    .get(ctx.workspaceId, r.sales_order_id, r.stated_day);
  return stands === undefined ? own.number : null;
}

/**
 * Under `shipping_billed_on = each_invoice` goods of two VAT rates each take their share of a charge. A draft from before a
 * change of the rate, issued after it, has goods without a day of their own that carry the new rate by now. Where that puts
 * them beside other goods than the charge was split for, the draft is written again and is right.
 */
function rateMoved(ctx: WorkspaceContext, invoiceId: string, rows: readonly GuardRow[]): OrderDeviation[] {
  const charge = rows.find((r) => r.so_ancillary === 1);
  if (charge === undefined || getSetting<string>(ctx, SHIPPING_BILLED_ON_SETTING) !== 'each_invoice') return [];
  const doc = ctx.store.db.prepare('SELECT supply_date, created_at FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, invoiceId) as { supply_date: string | null; created_at: string };
  if (doc.supply_date !== null) return [];
  const goods = rows.filter((r) => r.so_ancillary !== 1);
  /** Which goods stand under one rate together, by the first of each. */
  const together = (undated: string): number[] => {
    const eras = goods.map((r) => eraOf(ctx, r.stated_day ?? undated));
    return eras.map((e) => eras.indexOf(e));
  };
  const now = together(bookToday(ctx));
  // All under one rate now: every share of the charge carries it, however it was split.
  if (now.every((i) => i === 0) || now.join() === together(bookToday(ctx, doc.created_at)).join()) return [];
  return [{ position: charge.position, soLineId: charge.so_line_id, field: 'chargeAllocation', order: null, invoice: charge.quantity_milli, taxCode: charge.tax_code }];
}

/**
 * The issue guard (row inv-edit-guard), a pure read run before the issue transaction. Each linked invoice line is
 * compared with its order line: a quantity above what the order line still allows (delivered minus what other
 * live documents commit) refuses `exceeds_order`; a goods line at a different price, VAT code or item, and a charge
 * whose parts are not exactly the rule's (`chargeDeviations`), is a deviation the caller must explain with
 * `overrideReason` (D172, a per-call audited reason), else `order_line_differs`. An invoice with no order link
 * answers `ok` with no deviation and is untouched.
 */
export function orderIssueGuard(ctx: WorkspaceContext, invoiceId: string, overrideReason: unknown): Result {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.so_line_id, dl.id AS invoice_line_id, dl.position, dl.quantity_milli, dl.unit_price_minor, dl.line_total_minor, dl.tax_code, dl.item_id, dl.unit, dl.unit_num, dl.unit_den, dl.agreed_price_minor, dl.agreed_unit, dl.agreed_unit_num, dl.agreed_unit_den,
              sl.item_id AS so_item_id, sl.stamp_unit AS so_unit, sl.unit_num AS so_unit_num, sl.unit_den AS so_unit_den, sl.sales_order_id, sl.qty AS so_qty, sl.delivered_qty, sl.unit_price_rappen, sl.tax_code AS so_tax_code, sl.ancillary AS so_ancillary,
              l.deliveries, substr(dl.supply_date, 1, 10) AS stated_day, d.currency, so.currency AS so_currency
         FROM so_line_invoice l
         JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.id = l.invoice_line_id
         JOIN document d ON d.workspace_id = dl.workspace_id AND d.id = dl.document_id
         JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
         JOIN sales_order so ON so.workspace_id = sl.workspace_id AND so.id = sl.sales_order_id
        WHERE l.workspace_id = ? AND l.invoice_id = ?
        ORDER BY dl.position`,
    )
    .all(ctx.workspaceId, invoiceId) as GuardRow[];
  const deviations: OrderDeviation[] = [];
  const roundedPrices: RoundedPrice[] = [];
  // One order line may be billed on several lines of this invoice (one per VAT era or per Lieferschein,
  // US-D03.12): the quantity is judged per order line, summed over this invoice's lines.
  const billedHere = new Map<string, Exact>();
  const policy = invoicingPolicy(ctx);
  // In the order line's unit, like every quantity it is held against, and exactly: no rounding lets a piece through.
  for (const r of rows) billedHere.set(r.so_line_id, addExact(billedHere.get(r.so_line_id) ?? NOTHING, guardExact(r)));
  const judged = new Set<string>();
  for (const r of rows) {
    if (!judged.has(r.so_line_id)) {
      judged.add(r.so_line_id);
      const allowed = lessExact(whole(billableCeiling(policy, { qty: r.so_qty, delivered_qty: r.delivered_qty })), billedExact(ctx, r.so_line_id, { excludeDocumentId: invoiceId }));
      const billed = billedHere.get(r.so_line_id) ?? NOTHING;
      if (isMore(billed, allowed)) {
        return err('exceeds_order', {
          documentId: invoiceId,
          position: r.position,
          soLineId: r.so_line_id,
          quantityMilli: ceilMilli(billed),
          maxQuantityMilli: Math.max(0, floorMilli(allowed)),
        });
      }
      // US-D03.40: the draft was made from a Lieferschein that was taken back since, and states its day, rate and number.
      if (r.so_ancillary !== 1) {
        const standing = standingByNote(ctx, r.so_line_id);
        const elsewhere = heldByNote(ctx, r.so_line_id);
        for (const [note, qty] of heldByNote(ctx, r.so_line_id, invoiceId)) {
          // No tolerance: the planner counts what other invoices hold with the same rounding (`freeDeliveries`).
          if (qty <= Math.max(0, (standing.get(note)?.qty ?? 0) - (elsewhere.get(note) ?? 0))) continue;
          const row = ctx.store.db.prepare('SELECT number FROM delivery_note WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, note) as { number: string } | undefined;
          deviations.push({ position: r.position, soLineId: r.so_line_id, field: 'deliveryNote', order: null, invoice: row?.number ?? note });
        }
      }
    }
    // The same for a charge, which states the day of Lieferscheine without being on one.
    if (r.so_ancillary === 1) {
      const gone = goneNote(ctx, r);
      if (gone !== null) deviations.push({ position: r.position, soLineId: r.so_line_id, field: 'deliveryNote', order: null, invoice: gone });
    }
    // D235 critic B1: a line billing a different item than its order line is a deviation too.
    if ((r.item_id ?? null) !== (r.so_item_id ?? null)) {
      deviations.push({ position: r.position, soLineId: r.so_line_id, field: 'itemId', order: r.so_item_id, invoice: r.item_id });
    }
    // 100 in another currency is another price, whatever the number says (US-A10.32).
    if (r.currency !== r.so_currency) deviations.push({ position: r.position, soLineId: r.so_line_id, field: 'currency', order: r.so_currency, invoice: r.currency });
    // D235 W1 (US-D03.24): a charge line has no price split or code of its own; it is judged whole by the rule below.
    if (r.so_ancillary === 1) continue;
    // The order's own price; an order from a quote whose price a conversion had rounded away: what was lost of it.
    const lost = r.unit_price_rappen === 0 ? storedAgreed(r) : null;
    const agreed = lost ?? ownPrice(ctx, { item_id: r.so_item_id, unit_price_minor: r.unit_price_rappen, unit: r.so_unit, unit_num: r.so_unit_num, unit_den: r.so_unit_den });
    const price = r.item_id === r.so_item_id ? judgePrice(ctx, { ...r, id: r.invoice_line_id }, agreed) : { due: agreed.priceMinor, differs: r.unit_price_minor !== agreed.priceMinor };
    if (price.differs) deviations.push({ position: r.position, soLineId: r.so_line_id, field: 'unitPriceMinor', order: price.due, invoice: r.unit_price_minor });
    if (price.rounded !== undefined) roundedPrices.push({ ...price.rounded, soLineId: r.so_line_id });
    if ((r.tax_code ?? null) !== (r.so_tax_code ?? null)) {
      deviations.push({ position: r.position, soLineId: r.so_line_id, field: 'taxCode', order: r.so_tax_code, invoice: r.tax_code });
    }
  }
  // D04.3a: the discount of a line at the agreed price is the one its link gives it, in Rappen off.
  for (const d of partDeviations(ctx, invoiceId)) deviations.push({ position: d.position, soLineId: d.soLineId, field: 'discount', order: d.orderMinor, invoice: d.invoiceMinor });
  // D235 re-critic MAJOR 1: the charges, by equality with the one rule that planned them.
  const charges = chargeDeviations(ctx, invoiceId, rows);
  deviations.push(...charges.deviations, ...rateMoved(ctx, invoiceId, rows));
  const roundedParts = charges.rounded;
  // US-A10.32: every other line against what it was agreed at, the quote's price above all.
  const others = agreedDeviations(ctx, invoiceId);
  deviations.push(...others.deviations);
  const warnings = [...(others.departed.length > 0 ? [{ code: 'agreed_price_differs', lines: others.departed, count: others.departed.length }] : []), ...priceRounded([...roundedPrices, ...others.rounded])];
  const reason = typeof overrideReason === 'string' ? overrideReason.trim() : '';
  // Under `warn` nobody has to say why. Who does is heard: the reason stays on the lines it speaks about.
  const accepted = reason === '' ? deviations : [...deviations, ...others.departed];
  if (accepted.length === 0) return ok({ deviations: [], reason: null, roundedParts, warnings });
  if (reason.length > OVERRIDE_REASON_MAX) return err('invalid_input', { field: 'overrideReason', maxLength: OVERRIDE_REASON_MAX });
  if (reason.length === 0) {
    return err('order_line_differs', { documentId: invoiceId, deviations, warning: true, overrideWith: 'overrideReason' });
  }
  return ok({ deviations: accepted, reason, roundedParts, warnings });
}

/** A line whose price is what was agreed, rounded once into the unit it is billed in. */
export type RoundedPrice = ConvertedPrice & { lineId: string; position: number; soLineId?: string };

/**
 * A line's price held against what it was agreed at, in the unit it is billed in (US-A10.32). The converted price is
 * what is due, whoever wrote it: when it had to be rounded it is named with what it costs, typed or not. A price that
 * rounds away to 0.00 is no rounding any more: it gives the goods away, so it asks for a reason like any other price.
 */
function judgePrice(ctx: WorkspaceContext, line: PricedRow & { id: string; position: number; quantity_milli: number }, agreed: AgreedPrice): { due: number; differs: boolean; lost?: true; rounded?: RoundedPrice } {
  if (line.item_id === null) return { due: agreed.priceMinor, differs: line.unit_price_minor !== agreed.priceMinor };
  const converted = convertedPrice(line.quantity_milli, agreed.priceMinor, agreed, ownPrice(ctx, line));
  const due = converted.afterMinor;
  if (line.unit_price_minor !== due) return { due, differs: true };
  if (due === 0 && agreed.priceMinor !== 0) return { due: agreed.priceMinor, differs: true, lost: true };
  return { due, differs: false, ...(converted.exact ? {} : { rounded: { lineId: line.id, position: line.position, ...converted } }) };
}

/** D172: what the issue does when an invoice made from a quote charges another price than the quote. */
export const AGREED_PRICE_SETTING = 'documents.agreed_price_differs';

/**
 * The lines of an invoice that bill no order line, each against what it was agreed at: the line of the quote (or A10
 * order) the invoice was made from, else what the line itself remembers. Another price than the quote's asks for a reason
 * (`documents.agreed_price_differs` = `reason`) or is named in the answer (`warn`). A copy of a line is a new deal, so a
 * price typed on it is only its price; a price a conversion lost asks for the reason wherever it came from. A discount
 * other than the quote's is named under the same rule (D04.3a).
 */
function agreedDeviations(ctx: WorkspaceContext, invoiceId: string): { deviations: OrderDeviation[]; departed: OrderDeviation[]; rounded: RoundedPrice[] } {
  const rows = ctx.store.db
    .prepare(
      `SELECT dl.*, d.currency, s.type AS source_type, s.currency AS source_currency FROM document_line dl
         JOIN document d ON d.workspace_id = dl.workspace_id AND d.id = dl.document_id
         LEFT JOIN document s ON s.workspace_id = d.workspace_id AND s.id = d.source_document_id
        WHERE dl.workspace_id = ? AND dl.document_id = ? AND COALESCE(dl.price_open, 0) = 0
          AND NOT EXISTS (SELECT 1 FROM so_line_invoice l WHERE l.workspace_id = dl.workspace_id AND l.invoice_line_id = dl.id)
        ORDER BY dl.position`,
    )
    .all(ctx.workspaceId, invoiceId) as (PricedRow & { id: string; position: number; quantity_milli: number; line_total_minor: number; currency: string; source_type: string | null; source_currency: string | null })[];
  const asks = getSetting<string>(ctx, AGREED_PRICE_SETTING) !== 'warn';
  const out: { deviations: OrderDeviation[]; departed: OrderDeviation[]; rounded: RoundedPrice[] } = { deviations: [], departed: [], rounded: [] };
  for (const r of rows) {
    const source = sourceAgreed(ctx, r.id);
    const agreed = source ?? storedAgreed(r);
    if (agreed === null) continue;
    const agreedOn = source === null ? 'line' : (r.source_type ?? 'line');
    if (source !== null && r.source_currency !== r.currency) {
      (asks ? out.deviations : out.departed).push({ position: r.position, soLineId: null, lineId: r.id, agreedOn, field: 'currency', order: r.source_currency, invoice: r.currency });
      continue;
    }
    const discount = source === null ? null : quotedDiscountDiffers(ctx, r);
    if (discount !== null) (asks ? out.deviations : out.departed).push({ position: r.position, soLineId: null, lineId: r.id, agreedOn, field: 'discount', order: discount.quoteMinor, invoice: discount.invoiceMinor });
    const price = judgePrice(ctx, r, agreed);
    if (price.rounded !== undefined) out.rounded.push(price.rounded);
    if (!price.differs || (source === null && price.lost !== true)) continue;
    const deviation: OrderDeviation = { position: r.position, soLineId: null, lineId: r.id, agreedOn, field: 'unitPriceMinor', order: price.due, invoice: r.unit_price_minor };
    (asks || price.lost === true ? out.deviations : out.departed).push(deviation);
  }
  return out;
}

/**
 * Every line of an invoice whose price or currency is not what was agreed with the customer, read live, whatever
 * `documents.agreed_price_differs` says: the setting decides whether the issue asks, never whether a reader is told.
 */
export function agreedPriceDiffers(ctx: WorkspaceContext, invoiceId: string): OrderDeviation[] {
  const own = agreedDeviations(ctx, invoiceId);
  return [...own.deviations, ...own.departed].sort((a, b) => a.position - b.position);
}

/**
 * What a person who approves the issue of this draft has to see: every line that departs from the order or from what
 * was agreed. A pure read. A draft the guard refuses for its quantity names none, its approval is refused by name.
 */
export function issueDepartures(ctx: WorkspaceContext, invoiceId: string): OrderDeviation[] {
  const judged = orderIssueGuard(ctx, invoiceId, 'a reader, not an issue: any reason opens the guard, none is stored');
  return judged.ok ? (judged as unknown as { deviations: OrderDeviation[] }).deviations : [];
}

/** The order lines this draft and the other live documents bill more of than the order allows (the issue refuses them). */
export function billedBeyondOrder(ctx: WorkspaceContext, documentId: string): { soLineId: string; allowedMilli: number; billedMilli: number }[] {
  return linkedLines(ctx, documentId).flatMap((soLineId) => {
    const line = ctx.store.db.prepare('SELECT qty, delivered_qty FROM so_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, soLineId) as { qty: number; delivered_qty: number } | undefined;
    if (line === undefined) return [];
    const billed = billedExact(ctx, soLineId);
    const allowedMilli = billableCeiling(invoicingPolicy(ctx), line);
    return isMore(billed, whole(allowedMilli)) ? [{ soLineId, allowedMilli, billedMilli: ceilMilli(billed) }] : [];
  });
}

/** A charge part issued at a price that only carries the rounding of an exact split (critic m2). */
export interface ChargeRounding {
  position: number;
  soLineId: string;
  invoiceLineId: string;
  orderUnitPrice: number;
  partAmount: number;
}

/** Hoisted, so the kind is one place: the audited row names the invoice line, which is immutable once issued. */
const CHARGE_ROUNDING_KIND = 'document_line';

/**
 * Record each exempted charge part inside the issue transaction (critic m2): one audit row per part naming its
 * invoice line. The issued line holds the part amount and its price for good, and its link row names the order
 * line and the order price, so the row identifies which line, at which order price, billed which amount.
 */
export function recordChargeRounding(ctx: WorkspaceContext, parts: readonly ChargeRounding[]): void {
  for (const p of parts) {
    ctx.audit.record({ entityKind: CHARGE_ROUNDING_KIND, entityId: p.invoiceLineId, action: 'order_charge_rounding', actor: ctx.actor, at: ctx.clock.now() });
  }
}

/** The longest reason the override takes (the contact override's bound). */
export const OVERRIDE_REASON_MAX = 500;

/** Hoisted, so the kind is one place (the audit vocabulary reads `entityKind: <IDENT>` too). */
const ORDER_OVERRIDE_KIND = 'document';

/**
 * Record an accepted deviation inside the issue transaction: the reason and the deviations it accepted on each link
 * row of the invoice (`override_reason`, `override_deviations` as JSON, D235 critic r3 MINOR 5: the audit row has no
 * detail column, so the payload sits beside the reason, as `receipt_override.holders_json` does), and one audit row.
 */
export function recordOrderOverride(ctx: WorkspaceContext, invoiceId: string, reason: string, deviations: readonly OrderDeviation[] = []): void {
  ctx.store.db
    .prepare('UPDATE so_line_invoice SET override_reason = ?, override_deviations = ? WHERE workspace_id = ? AND invoice_id = ?')
    .run(reason, JSON.stringify(deviations), ctx.workspaceId, invoiceId);
  // A line that bills no order line has no link to keep the reason on: it keeps it itself (US-A10.32).
  const keep = ctx.store.db.prepare('UPDATE document_line SET agreed_deviation_reason = ? WHERE workspace_id = ? AND document_id = ? AND id = ?');
  for (const d of deviations) if (d.lineId !== undefined) keep.run(reason, ctx.workspaceId, invoiceId, d.lineId);
  ctx.audit.record({ entityKind: ORDER_OVERRIDE_KIND, entityId: invoiceId, action: 'order_line_override', actor: ctx.actor, at: ctx.clock.now() });
}

/**
 * An invoice issued at another price than agreed while nobody had to say why (`warn`): one audit row, so the differing
 * case stays on record (D287). Which lines: `get_document` answers `agreedPriceDiffers`, from rows that no longer change.
 */
export function recordAgreedDeparture(ctx: WorkspaceContext, invoiceId: string): void {
  ctx.audit.record({ entityKind: ORDER_OVERRIDE_KIND, entityId: invoiceId, action: 'agreed_price_departed', actor: ctx.actor, at: ctx.clock.now() });
}

/** A credit line that returns goods of an order line: its index in the request, the invoice position, the order line. */
export interface CreditOrderLine {
  index: number;
  position: number;
  soLineId: string;
}

/**
 * Validate the order lines a credit note names (`lines[n].soLineId`), a pure read: the credited invoice's line at
 * that position must bill that order line, else `invalid_input` on `lines[n].soLineId`.
 */
export function validateCreditOrderLines(ctx: WorkspaceContext, invoiceId: string, named: readonly CreditOrderLine[]): Result | null {
  const check = ctx.store.db.prepare(
    `SELECT 1 FROM so_line_invoice l
       JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.id = l.invoice_line_id
      WHERE l.workspace_id = ? AND l.invoice_id = ? AND dl.position = ? AND l.so_line_id = ? LIMIT 1`,
  );
  for (const n of named) {
    if (typeof n.soLineId !== 'string' || n.soLineId.length === 0 || check.get(ctx.workspaceId, invoiceId, n.position, n.soLineId) === undefined) {
      return err('invalid_input', {
        field: `lines[${n.index}].soLineId`,
        position: n.position,
        soLineId: n.soLineId,
        reason: 'the invoice line at this position does not bill that order line',
      });
    }
  }
  return null;
}

/**
 * D235 critic M3: cancelling an issued credit note takes back what it released. When that quantity was billed
 * again since, the order line would be billed twice, so the cancel refuses `already_rebilled` naming the line: the
 * way out is to credit or cancel the later invoice first. The same (`credited_delivery_gone`) where the Lieferschein of the
 * credited invoice was taken back or another invoice bills it by now. A pure read, run before and again inside the transaction.
 */
export function creditCancelGuard(ctx: WorkspaceContext, creditNoteId: string): Result | null {
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT sl.id, sl.qty, sl.delivered_qty, sl.unit_num, sl.unit_den, sl.ancillary FROM so_line_invoice l
         JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
         JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
        WHERE l.workspace_id = ? AND l.invoice_id = ? AND d.type = 'credit_note'`,
    )
    .all(ctx.workspaceId, creditNoteId) as { id: string; qty: number; delivered_qty: number; unit_num: number | null; unit_den: number | null; ancillary: number }[];
  const policy = invoicingPolicy(ctx);
  for (const r of rows) {
    const ceiling = billableCeiling(policy, { qty: r.qty, delivered_qty: r.delivered_qty });
    const after = billedExact(ctx, r.id, { excludeDocumentId: creditNoteId });
    if (isMore(after, whole(ceiling))) {
      return err('already_rebilled', {
        documentId: creditNoteId,
        soLineId: r.id,
        billedQty: ceilMilli(after),
        maxQuantityMilli: ceiling,
        reason: 'the quantity this credit released was billed again; credit or cancel the later invoice first',
      });
    }
    const goneAs = (deliveryNote: string): Result =>
      err('credited_delivery_gone', {
        documentId: creditNoteId,
        soLineId: r.id,
        deliveryNote,
        reason: 'the delivery note of the credited invoice was taken back or is billed by another invoice; leave the credit note and bill the new delivery',
      });
    // A charge is on no Lieferschein: it states the day of one, and that day must still have goods, as at the issue.
    if (r.ancillary === 1) {
      const gone = creditedCharges(ctx, creditNoteId, r.id).map((c) => goneNote(ctx, c)).find((n) => n !== null);
      if (gone !== undefined) return goneAs(gone as string);
      continue;
    }
    // The invoice would bill its Lieferschein again: one taken back since, or one another invoice bills by now, states a day and a
    // rate that are no longer true. The thousandths of another unit are rounded and refuse nothing.
    const now = heldByNote(ctx, r.id);
    const dust = (r.unit_num ?? 1) === (r.unit_den ?? 1) ? 0 : ROUNDED_AT_MOST;
    const standing = standingByNote(ctx, r.id);
    for (const [note, qty] of heldByNote(ctx, r.id, undefined, creditNoteId)) {
      if (qty <= (now.get(note) ?? 0) || qty <= (standing.get(note)?.qty ?? 0) + dust) continue;
      const row = ctx.store.db.prepare('SELECT number FROM delivery_note WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, note) as { number: string } | undefined;
      return goneAs(row?.number ?? note);
    }
  }
  return null;
}

/** The lines of the credited invoice that a credit note gives back of one charge. §H-TENANT. */
function creditedCharges(ctx: WorkspaceContext, creditNoteId: string, soLineId: string): Pick<GuardRow, 'deliveries' | 'stated_day' | 'sales_order_id'>[] {
  return ctx.store.db
    .prepare(
      `SELECT l.deliveries, substr(il.supply_date, 1, 10) AS stated_day, sl.sales_order_id
         FROM so_line_invoice c
         JOIN document cn ON cn.workspace_id = c.workspace_id AND cn.id = c.invoice_id
         JOIN document_line cl ON cl.workspace_id = c.workspace_id AND cl.id = c.invoice_line_id
         JOIN so_line_invoice l ON l.workspace_id = c.workspace_id AND l.so_line_id = c.so_line_id AND l.invoice_id = cn.credited_document_id
         JOIN document_line il ON il.workspace_id = l.workspace_id AND il.id = l.invoice_line_id AND il.position = cl.credited_line_position
         JOIN so_line sl ON sl.workspace_id = c.workspace_id AND sl.id = c.so_line_id
        WHERE c.workspace_id = ? AND c.invoice_id = ? AND c.so_line_id = ?`,
    )
    .all(ctx.workspaceId, creditNoteId, soLineId) as Pick<GuardRow, 'deliveries' | 'stated_day' | 'sales_order_id'>[];
}

interface CreditedLink {
  qty: number;
  quantity_milli: number;
  net_minor: number | null;
  invoice_id: string;
  item_id: string | null;
  unit_num: number | null;
  unit_den: number | null;
  so_item_id: string | null;
  so_unit_num: number | null;
  so_unit_den: number | null;
  unit_price_rappen: number;
}

/** D04.3a: what a credit takes back of the net its invoice link holds, by the rule of a part; null without a discount. */
function netGivenBack(ctx: WorkspaceContext, creditNoteId: string, n: CreditOrderLine, link: CreditedLink, quantityMilli: number): number | null {
  if (link.net_minor === null) return null;
  const before = ctx.store.db
    .prepare(
      `SELECT dl.quantity_milli AS milli, l.net_minor AS net, d.status FROM so_line_invoice l
         JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
         JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.id = l.invoice_line_id
        WHERE l.workspace_id = ? AND l.so_line_id = ? AND d.credited_document_id = ? AND d.id <> ? AND d.status <> 'cancelled' AND dl.credited_line_position = ?`,
    )
    .all(ctx.workspaceId, n.soLineId, link.invoice_id, creditNoteId, n.position) as { milli: number; net: number | null; status: string }[];
  const milli = (rows: typeof before): number => rows.reduce((sum, r) => sum + r.milli, 0);
  // Drafts count while they leave enough, as for the money of the line (`creditedParts`).
  const counted = link.quantity_milli - milli(before) >= quantityMilli ? before : before.filter((r) => r.status !== 'draft');
  const exact = (q: number): Exact => exactInUnit({ quantityMilli: q, itemId: link.item_id, unitNum: link.unit_num, unitDen: link.unit_den }, { itemId: link.so_item_id, unitNum: link.so_unit_num, unitDen: link.so_unit_den });
  const all = exact(link.quantity_milli);
  const part = nextPart(
    { qty: all, unitPriceMinor: link.unit_price_rappen, discount: { kind: 'amount', value: valueOf(all, link.unit_price_rappen) - link.net_minor, qty: null } },
    { qty: exact(milli(counted)), netMinor: counted.reduce((sum, r) => sum - (r.net ?? 0), 0) },
    exact(quantityMilli),
  );
  return 0 - part;
}

/**
 * Link a credit note's lines to the order lines they return, negatively; they count once the credit is issued. A line
 * credited in full returns what its link holds; a part returns its share of it, so the unit of the order line stays.
 */
export function linkCreditLines(ctx: WorkspaceContext, creditNoteId: string, named: readonly CreditOrderLine[]): void {
  if (named.length === 0) return;
  const lineAt = ctx.store.db.prepare(
    'SELECT id, quantity_milli FROM document_line WHERE workspace_id = ? AND document_id = ? AND credited_line_position = ?',
  );
  const billedAt = ctx.store.db.prepare(
    `SELECT l.qty, dl.quantity_milli, l.net_minor, l.invoice_id, dl.item_id, dl.unit_num, dl.unit_den, sl.item_id AS so_item_id, sl.unit_num AS so_unit_num, sl.unit_den AS so_unit_den, sl.unit_price_rappen FROM so_line_invoice l
       JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.id = l.invoice_line_id
       JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
       JOIN document cn ON cn.workspace_id = l.workspace_id AND cn.credited_document_id = l.invoice_id
      WHERE l.workspace_id = ? AND cn.id = ? AND dl.position = ? AND l.so_line_id = ? LIMIT 1`,
  );
  const insert = ctx.store.db.prepare(
    `INSERT INTO so_line_invoice (id, workspace_id, so_line_id, invoice_id, invoice_line_id, qty, idempotency_key, created_at, net_minor)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
  );
  for (const n of named) {
    const line = lineAt.get(ctx.workspaceId, creditNoteId, n.position) as { id: string; quantity_milli: number } | undefined;
    if (line === undefined) continue;
    const billed = billedAt.get(ctx.workspaceId, creditNoteId, n.position, n.soLineId) as CreditedLink | undefined;
    const back = billed === undefined || billed.quantity_milli === 0 ? line.quantity_milli : Math.round((billed.qty * line.quantity_milli) / billed.quantity_milli);
    insert.run(ctx.ids.next('soli'), ctx.workspaceId, n.soLineId, creditNoteId, line.id, 0 - back, ctx.clock.now(), billed === undefined ? null : netGivenBack(ctx, creditNoteId, n, billed, line.quantity_milli));
  }
}
