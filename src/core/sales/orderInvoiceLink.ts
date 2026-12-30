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
import { bearsNoVat, neverLiableUntil } from '../vat/saldoGenerations.js';
import type { SoLineRow } from './salesOrders.js';
import { bookToday } from '../time/day.js';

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

/**
 * Is the whole supply made while the company bears no VAT, so that a line without a code is right and no departure from its order? A service
 * period counts to its last day. Without a stated day only where the company never was liable: one that has left the VAT is asked, never guessed.
 */
function supplyWithoutVat(ctx: WorkspaceContext, statedDay: string | null, periodEnd: string | null): boolean {
  return statedDay === null ? neverLiableUntil(ctx, bookToday(ctx)) : bearsNoVat(ctx, statedDay.slice(0, 10), periodEnd?.slice(0, 10) ?? null);
}

/** Whether a line shows no VAT: an empty code (the Studio's «Keine MWST») or `none`. */
const isUncoded = (code: string | null): boolean => (code ?? '') === '' || code === 'none';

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
    weights.set(l.tax_code ?? '', (weights.get(l.tax_code ?? '') ?? 0) + Math.round((l.qty * l.unit_price_rappen) / 1000));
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
  const net = (q: number) => Math.round((q * price) / 1000);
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
  const total = (price: number) => Math.round((qtyMilli * price) / 1000);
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
 */
export function ruleChargePlan(
  ctx: WorkspaceContext,
  lines: readonly SoLineRow[],
  goodsNow: readonly { line: SoLineRow; qty: number }[],
  requested: ReadonlyMap<string, number> = new Map(),
  excludeDocumentId?: string,
): { parts: ChargePart[]; over: ChargeOverAllocation[] } {
  const parts: ChargePart[] = [];
  const over: ChargeOverAllocation[] = [];
  const charges = lines.filter((l) => isChargeLine(l));
  if (goodsNow.length === 0 || charges.length === 0) return { parts, over };
  const net = (qty: number, price: number) => Math.round((qty * price) / 1000);
  const mode = getSetting<string>(ctx, SHIPPING_BILLED_ON_SETTING) === 'each_invoice' ? 'each_invoice' : 'first_invoice';
  const policy = invoicingPolicy(ctx);
  const goods = lines.filter((l) => !isChargeLine(l));
  const { weights, normal } = orderChargeWeights(ctx, lines);
  const now = new Map<string, number>();
  for (const g of goodsNow) now.set(g.line.id, (now.get(g.line.id) ?? 0) + g.qty);
  const billed = (l: SoLineRow) => Math.min(l.invoiced_qty + (now.get(l.id) ?? 0), l.qty);
  for (const c of charges) {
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
        const total = basket.reduce((n, l) => n + net(l.qty, l.unit_price_rappen), 0);
        const done = basket.reduce((n, l) => n + net(billed(l), l.unit_price_rappen), 0);
        if (total > 0 && !basket.every((l) => billed(l) >= l.qty)) {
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
function partOf(c: SoLineRow, qty: number, amount: number, code: string): ChargePart {
  const price = c.unit_price_rappen;
  return {
    line: c,
    qty,
    taxCode: code || null,
    ...(Math.round((qty * price) / 1000) === amount ? {} : { unitPriceMinor: priceForAmount(qty, amount, price) }),
  };
}

/** A charge code live above its allocation (D03 §11 re-cut, edge case a): reported by the guard, never auto-credited. */
export interface ChargeOverAllocation {
  soLineId: string;
  taxCode: string | null;
  allocatedQty: number;
  liveQty: number;
}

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
         COALESCE(SUM(CASE WHEN l.qty < 0 THEN -ABS(dl.line_total_minor) ELSE dl.line_total_minor END), 0) AS amount ${LIVE}`;
  const rows = (excludeDocumentId === undefined
    ? ctx.store.db.prepare(`${select} GROUP BY COALESCE(dl.tax_code, '')`).all(ctx.workspaceId, soLineId)
    : ctx.store.db.prepare(`${select} AND l.invoice_id <> ? GROUP BY COALESCE(dl.tax_code, '')`).all(ctx.workspaceId, soLineId, excludeDocumentId)) as {
    code: string;
    qty: number;
    amount: number;
  }[];
  return new Map(rows.filter((r) => r.qty !== 0 || r.amount !== 0).map((r) => [r.code, { qty: r.qty, amount: r.amount }]));
}

/**
 * Was a charge billed in full by other invoices, and what of it carries no code rightly, for days without duty? Then nothing of it is left to
 * bill, and the codes its parts lost are no departure. A charge billed only in part this way stays a deviation: the plan counts per code and
 * would leave its rest out. False for a book whose company is always liable. §H-TENANT.
 */
function billedInFullWithoutVat(ctx: WorkspaceContext, charge: SoLineRow, excludeDocumentId: string): boolean {
  const rows = ctx.store.db
    .prepare(
      `SELECT dl.tax_code AS code, COALESCE(dl.supply_date, d.supply_date, d.issue_date) AS day, dl.supply_period_end AS until, l.qty AS qty ${LIVE} AND l.invoice_id <> ?`,
    )
    .all(ctx.workspaceId, charge.id, excludeDocumentId) as { code: string | null; day: string | null; until: string | null; qty: number }[];
  if (rows.reduce((n, r) => n + r.qty, 0) !== billableCeiling(invoicingPolicy(ctx), charge)) return false;
  return rows.every((r) => !isUncoded(r.code) || supplyWithoutVat(ctx, r.day, r.until));
}

/** An order's lines as they stand without one document: each line's committed quantity from the OTHER live documents. */
function linesWithout(ctx: WorkspaceContext, orderId: string, documentId: string): SoLineRow[] {
  const lines = ctx.store.db
    .prepare('SELECT * FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort')
    .all(ctx.workspaceId, orderId) as SoLineRow[];
  return lines.map((l) => ({ ...l, invoiced_qty: committedQty(ctx, l.id, documentId) }));
}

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
  so_item_id: string | null;
  sales_order_id: string;
  so_qty: number;
  so_ancillary: number | null;
  delivered_qty: number;
  unit_price_rappen: number;
  so_tax_code: string | null;
  /** The day of the supply the invoice line, its document, the order line or the order states, in this order; null when none does. */
  stated_day: string | null;
  /** The last day of a service period, from the line that states the day. */
  stated_end: string | null;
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
    const goodsQty = new Map<string, number>();
    for (const r of rows) {
      if (r.sales_order_id !== orderId || r.so_ancillary === 1) continue;
      goodsQty.set(r.so_line_id, (goodsQty.get(r.so_line_id) ?? 0) + r.quantity_milli);
    }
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
      const charge = byId.get(o.soLineId);
      if (isUncoded(o.taxCode) && charge !== undefined && billedInFullWithoutVat(ctx, charge, invoiceId)) continue;
      const at = rows.find((r) => r.so_line_id === o.soLineId)?.position ?? rows.find((r) => r.sales_order_id === orderId)?.position ?? 0;
      deviations.push({ position: at, soLineId: o.soLineId, field: 'chargeAllocation', order: o.allocatedQty, invoice: o.liveQty, taxCode: o.taxCode });
    }
    // Everything this invoice bills of the order was supplied without VAT duty: its charge has no codes to split over, so it is judged whole,
    // by quantity and amount. A code that shows VAT there is refused by the issue itself (`vat_outside_duty`).
    const whole = rows.every((r) => r.sales_order_id !== orderId || supplyWithoutVat(ctx, r.stated_day, r.stated_end));
    for (const charge of lines.filter((l) => isChargeLine(l))) {
      const expected = new Map<string, Sum>();
      for (const p of plan.filter((x) => x.line.id === charge.id)) {
        add(expected, whole ? null : p.taxCode, p.qty, Math.round((p.qty * (p.unitPriceMinor ?? charge.unit_price_rappen)) / 1000), 0);
      }
      const parts = rows.filter((r) => r.so_line_id === charge.id);
      const drafted = new Map<string, Sum>();
      for (const r of parts) add(drafted, whole ? null : r.tax_code, r.quantity_milli, r.line_total_minor, r.position);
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
      for (const [k, e] of expected) {
        if (!drafted.has(k)) deviations.push({ position: firstPosition, soLineId: charge.id, field: 'quantityMilli', order: e.qty, invoice: 0, taxCode: codeOf(k) });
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
        WHERE l.workspace_id = ? AND l.invoice_id = ? AND l.qty > 0
        ORDER BY l.created_at, l.rowid LIMIT 1`,
    )
    .get(ctx.workspaceId, documentId) as { id: string; number: string; payment_terms_days: number | null } | undefined;
  return row === undefined ? undefined : { id: row.id, number: row.number, paymentTermsDays: row.payment_terms_days };
}

/** The live link rows: the document exists and is not cancelled, its line exists, a credit counts once issued. */
const LIVE = `FROM so_line_invoice l
  JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
  JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.invoice_id AND dl.id = l.invoice_line_id
 WHERE l.workspace_id = ? AND l.so_line_id = ? AND d.status <> 'cancelled' AND (d.type = 'invoice' OR d.status <> 'draft')`;

/** The committed quantity of an order line (drafts and issued invoices, minus issued credits), optionally without one document. */
export function committedQty(ctx: WorkspaceContext, soLineId: string, excludeDocumentId?: string): number {
  const row = (excludeDocumentId === undefined
    ? ctx.store.db.prepare(`SELECT COALESCE(SUM(l.qty), 0) AS n ${LIVE}`).get(ctx.workspaceId, soLineId)
    : ctx.store.db.prepare(`SELECT COALESCE(SUM(l.qty), 0) AS n ${LIVE} AND l.invoice_id <> ?`).get(ctx.workspaceId, soLineId, excludeDocumentId)) as { n: number };
  return Math.max(0, row.n);
}

/** The quantity of an order line billed by ISSUED invoices, minus issued credits: what `invoiced` means. */
export function issuedQty(ctx: WorkspaceContext, soLineId: string): number {
  const row = ctx.store.db
    .prepare(`SELECT COALESCE(SUM(l.qty), 0) AS n ${LIVE} AND d.status <> 'draft'`)
    .get(ctx.workspaceId, soLineId) as { n: number };
  return Math.max(0, row.n);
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
  if (status !== order.status) {
    ctx.store.db.prepare('UPDATE sales_order SET status = ? WHERE workspace_id = ? AND id = ?').run(status, ctx.workspaceId, orderId);
  }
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

/**
 * Each link row of a draft with the identity of the line it points at (position, item, description), read before
 * the lines are rewritten (D235 critic B1: a link follows its ORDER LINE, never a bare position).
 */
export type CapturedLinks = { id: string; soLineId: string; position: number; itemId: string | null; description: string | null }[];

export function captureLinks(ctx: WorkspaceContext, documentId: string): CapturedLinks {
  return (
    ctx.store.db
      .prepare(
        `SELECT l.id, l.so_line_id AS soLineId, dl.position, dl.item_id AS itemId, dl.description FROM so_line_invoice l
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
 * After a draft's lines were rewritten (new ids), each link follows ITS ORDER LINE, never a position (D235 critic
 * B1): a new line naming `soLineId` takes that order line's link; otherwise a link lands on an unclaimed new line
 * with the SAME item and description as the line it pointed at (the same position first, so an edited quantity or
 * price keeps its link, then any position, so a reorder keeps it too). A link whose line was removed, or whose item
 * or description changed, is dropped (released). The kept link takes its new line's quantity, so the draft commits
 * what it bills; the issue guard judges the result (`orderIssueGuard`).
 */
export function repointLinks(
  ctx: WorkspaceContext,
  documentId: string,
  captured: CapturedLinks,
  named: readonly (string | undefined)[] = [],
): void {
  if (captured.length === 0) return;
  const lines = ctx.store.db
    .prepare('SELECT id, position, item_id, description, quantity_milli FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(ctx.workspaceId, documentId) as { id: string; position: number; item_id: string | null; description: string | null; quantity_milli: number }[];
  const repoint = ctx.store.db.prepare('UPDATE so_line_invoice SET invoice_line_id = ?, qty = ? WHERE workspace_id = ? AND id = ?');
  const drop = ctx.store.db.prepare('DELETE FROM so_line_invoice WHERE workspace_id = ? AND id = ?');
  const claimed = new Set<string>();
  const placed = new Map<string, (typeof lines)[number]>();
  // 1. A line naming its order line claims that link.
  lines.forEach((line, index) => {
    const id = named[index];
    if (id === undefined) return;
    const link = captured.find((c) => c.soLineId === id && !placed.has(c.id));
    if (link === undefined) return;
    placed.set(link.id, line);
    claimed.add(line.id);
  });
  // 2. Every other link: the same item and description, the same position first, then any unclaimed position.
  const same = (c: CapturedLinks[number], l: (typeof lines)[number]) =>
    (c.itemId ?? null) === (l.item_id ?? null) && (c.description ?? null) === (l.description ?? null);
  const free = (l: (typeof lines)[number], index: number) => !claimed.has(l.id) && named[index] === undefined;
  for (const link of captured) {
    if (placed.has(link.id)) continue;
    const match =
      lines.find((l, i) => free(l, i) && l.position === link.position && same(link, l)) ?? lines.find((l, i) => free(l, i) && same(link, l));
    if (match === undefined) continue;
    placed.set(link.id, match);
    claimed.add(match.id);
  }
  for (const link of captured) {
    const line = placed.get(link.id);
    if (line === undefined) drop.run(ctx.workspaceId, link.id);
    else repoint.run(line.id, line.quantity_milli, ctx.workspaceId, link.id);
  }
  refreshOrderLines(ctx, captured.map((c) => c.soLineId));
}

/** One linked invoice line that differs from its order line in price or VAT code. */
export interface OrderDeviation {
  position: number;
  soLineId: string;
  field: 'unitPriceMinor' | 'taxCode' | 'itemId' | 'quantityMilli' | 'amountMinor' | 'chargeAllocation';
  order: number | string | null;
  invoice: number | string | null;
  /** A charge part the rule plans and the draft lacks, or a code live above its allocation (`chargeAllocation`, order:
   *  the allocated quantity, invoice: the live one): the code (D235 re-critic MAJOR 1, D03 §11 re-cut). */
  taxCode?: string | null;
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
      `SELECT l.so_line_id, dl.id AS invoice_line_id, dl.position, dl.quantity_milli, dl.unit_price_minor, dl.line_total_minor, dl.tax_code, dl.item_id,
              sl.item_id AS so_item_id, sl.sales_order_id, sl.qty AS so_qty, sl.delivered_qty, sl.unit_price_rappen, sl.tax_code AS so_tax_code, sl.ancillary AS so_ancillary,
              COALESCE(dl.supply_date, d.supply_date, sl.supply_date, so.supply_date) AS stated_day,
              COALESCE(dl.supply_period_end, CASE WHEN dl.supply_date IS NULL AND d.supply_date IS NULL THEN sl.supply_period_end END) AS stated_end
         FROM so_line_invoice l
         JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.id = l.invoice_line_id
         JOIN document d ON d.workspace_id = dl.workspace_id AND d.id = dl.document_id
         JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
         JOIN sales_order so ON so.workspace_id = sl.workspace_id AND so.id = sl.sales_order_id
        WHERE l.workspace_id = ? AND l.invoice_id = ? AND l.qty > 0
        ORDER BY dl.position`,
    )
    .all(ctx.workspaceId, invoiceId) as GuardRow[];
  const deviations: OrderDeviation[] = [];
  // One order line may be billed on several lines of this invoice (one per VAT era or per Lieferschein,
  // US-D03.12): the quantity is judged per order line, summed over this invoice's lines.
  const billedHere = new Map<string, number>();
  const policy = invoicingPolicy(ctx);
  for (const r of rows) billedHere.set(r.so_line_id, (billedHere.get(r.so_line_id) ?? 0) + r.quantity_milli);
  const judged = new Set<string>();
  for (const r of rows) {
    if (!judged.has(r.so_line_id)) {
      judged.add(r.so_line_id);
      const allowed = billableCeiling(policy, { qty: r.so_qty, delivered_qty: r.delivered_qty }) - committedQty(ctx, r.so_line_id, invoiceId);
      const billed = billedHere.get(r.so_line_id) ?? 0;
      if (billed > allowed) {
        return err('exceeds_order', {
          documentId: invoiceId,
          position: r.position,
          soLineId: r.so_line_id,
          quantityMilli: billed,
          maxQuantityMilli: Math.max(0, allowed),
        });
      }
    }
    // D235 critic B1: a line billing a different item than its order line is a deviation too.
    if ((r.item_id ?? null) !== (r.so_item_id ?? null)) {
      deviations.push({ position: r.position, soLineId: r.so_line_id, field: 'itemId', order: r.so_item_id, invoice: r.item_id });
    }
    // D235 W1 (US-D03.24): a charge line has no price split or code of its own; it is judged whole by the rule below.
    if (r.so_ancillary === 1) continue;
    if (r.unit_price_minor !== r.unit_price_rappen) {
      deviations.push({ position: r.position, soLineId: r.so_line_id, field: 'unitPriceMinor', order: r.unit_price_rappen, invoice: r.unit_price_minor });
    }
    if ((r.tax_code ?? null) !== (r.so_tax_code ?? null) && !(isUncoded(r.tax_code) && supplyWithoutVat(ctx, r.stated_day, r.stated_end))) {
      deviations.push({ position: r.position, soLineId: r.so_line_id, field: 'taxCode', order: r.so_tax_code, invoice: r.tax_code });
    }
  }
  // D235 re-critic MAJOR 1: the charges, by equality with the one rule that planned them.
  const charges = chargeDeviations(ctx, invoiceId, rows);
  deviations.push(...charges.deviations);
  const roundedParts = charges.rounded;
  if (deviations.length === 0) return ok({ deviations: [], reason: null, roundedParts });
  const reason = typeof overrideReason === 'string' ? overrideReason.trim() : '';
  if (reason.length > OVERRIDE_REASON_MAX) return err('invalid_input', { field: 'overrideReason', maxLength: OVERRIDE_REASON_MAX });
  if (reason.length === 0) {
    return err('order_line_differs', { documentId: invoiceId, deviations, warning: true, overrideWith: 'overrideReason' });
  }
  return ok({ deviations, reason, roundedParts });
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
const OVERRIDE_REASON_MAX = 500;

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
  ctx.audit.record({ entityKind: ORDER_OVERRIDE_KIND, entityId: invoiceId, action: 'order_line_override', actor: ctx.actor, at: ctx.clock.now() });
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
 * way out is to credit or cancel the later invoice first. A pure read, run before and again inside the transaction.
 */
export function creditCancelGuard(ctx: WorkspaceContext, creditNoteId: string): Result | null {
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT sl.id, sl.qty, sl.delivered_qty FROM so_line_invoice l
         JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
        WHERE l.workspace_id = ? AND l.invoice_id = ? AND l.qty < 0`,
    )
    .all(ctx.workspaceId, creditNoteId) as { id: string; qty: number; delivered_qty: number }[];
  const policy = invoicingPolicy(ctx);
  for (const r of rows) {
    const ceiling = billableCeiling(policy, { qty: r.qty, delivered_qty: r.delivered_qty });
    const after = committedQty(ctx, r.id, creditNoteId);
    if (after > ceiling) {
      return err('already_rebilled', {
        documentId: creditNoteId,
        soLineId: r.id,
        billedQty: after,
        maxQuantityMilli: ceiling,
        reason: 'the quantity this credit released was billed again; credit or cancel the later invoice first',
      });
    }
  }
  return null;
}

/** Link a credit note's lines to the order lines they return, negatively; they count once the credit is issued. */
export function linkCreditLines(ctx: WorkspaceContext, creditNoteId: string, named: readonly CreditOrderLine[]): void {
  if (named.length === 0) return;
  const lineAt = ctx.store.db.prepare(
    'SELECT id, quantity_milli FROM document_line WHERE workspace_id = ? AND document_id = ? AND credited_line_position = ?',
  );
  const insert = ctx.store.db.prepare(
    `INSERT INTO so_line_invoice (id, workspace_id, so_line_id, invoice_id, invoice_line_id, qty, idempotency_key, created_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
  );
  for (const n of named) {
    const line = lineAt.get(ctx.workspaceId, creditNoteId, n.position) as { id: string; quantity_milli: number } | undefined;
    if (line === undefined) continue;
    insert.run(ctx.ids.next('soli'), ctx.workspaceId, n.soLineId, creditNoteId, line.id, -line.quantity_milli, ctx.clock.now());
  }
}
