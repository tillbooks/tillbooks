/**
 * D343 (C00 US-C00.37), WHAT A CUSTOMER OWES AND HAS ON ORDER, as one figure with its parts.
 *
 *   owed        the open invoices, `customerBalance` (A16) as it stands: this module derives no open amount of its own
 *   parked      payments nobody allocated yet, negative, from the same answer
 *   delivered   what orders delivered and no ISSUED invoice bills yet
 *   ordered     what orders still have to deliver and no ISSUED invoice bills yet
 *
 *   above       what a DRAFT invoice made from an order bills above what that order counts
 *
 * NEVER TWICE. An order line counts with its quantity less what issued invoices bill of it and issued credit notes gave
 * back (`sumLinks`, exact, in the line's own unit). The moment an invoice is issued its amount moves from the order to
 * the open items. A draft made from an order counts only with what it bills above it: a dearer price, more pieces, a
 * line of its own, anything of an order that is closed or cancelled. So issuing it never raises the figure unseen
 * (`amountOfDocument` is that same difference). A draft that belongs to no order counts nowhere.
 *
 * GROSS, IN THE BASE CURRENCY. Open items are gross, so the orders are priced gross as an invoice of the rest would
 * post (`salesLineTotals`). A foreign order counts at the rate stored on it, one without a stored rate at the rate an
 * invoice of today would take. What cannot be said that way (no rate at all, no VAT to compute) is named in its own
 * currency under `notConverted`, `complete` is false and the total leaves it out: nothing is guessed, nothing is mixed,
 * and an invoice of such an order counts whole, because the figure does not hold it.
 *
 * ONLY WHAT IS OPEN IS READ. An order that is `invoiced` has nothing left (its status falls back when a credit note
 * gives a quantity back), so it is not read; the lines and the links of the open ones come in one statement each.
 *
 * A pure read, fenced by `workspace_id` (§H-TENANT).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { customerBalance, type OpenItem } from '../debtors/openItems.js';
import { baseCurrencyOf, resolveFxRate } from '../fx/rates.js';
import { convertMinor, parseRate } from '../fx/rateMath.js';
import { bookToday } from '../time/day.js';
import { mergeIdentityRows, resolveContactRef } from './contact.js';
import { salesLineTotals } from './invoice.js';
import { lineGross } from './lineAmount.js';
import { isChargeLine, orderChargeParts, sumLinks, type LinkQty } from './orderInvoiceLink.js';
import type { SalesOrderRow, SoLineRow } from './salesOrders.js';
import { NOTHING, addExact, exactInUnit, isMore, lessExact, samePriceAcrossUnits, sameFactor, valueOf, whole, type Exact } from './unitMath.js';

/** One order that still holds something for this customer. */
export interface ExposureOrder {
  kind: 'sales_order' | 'document';
  id: string;
  number: string | null;
  status: string;
  currency: string;
  /** Gross, in the order's own currency. */
  deliveredGrossMinor: number;
  orderedGrossMinor: number;
  /** The same in the base currency at the order's own rate. */
  deliveredMinor: number;
  orderedMinor: number;
}

/** A draft invoice made from an order that bills more than the order counts for it. */
export interface ExposureAbove {
  documentId: string;
  /** The first order it bills. */
  orderNumber: string | null;
  /** Base currency, gross: only what is above the order. */
  minor: number;
}

/** What the total leaves out, in its own currency, and why. */
export interface ExposureGap {
  kind: 'sales_order' | 'document';
  id: string;
  number: string | null;
  currency: string;
  /** Net amount in its own currency: the one figure that is certain without a rate or a VAT computation. */
  netMinor: number;
  reason: 'no_rate' | 'vat_unknown';
}

export interface Exposure {
  customerId: string;
  mergedFrom: string | null;
  customerName: string | null;
  asOf: string;
  baseCurrency: string;
  owedMinor: number;
  parkedMinor: number;
  deliveredMinor: number;
  orderedMinor: number;
  aboveOrderMinor: number;
  totalMinor: number;
  complete: boolean;
  items: OpenItem[];
  orders: ExposureOrder[];
  aboveOrder: ExposureAbove[];
  notConverted: ExposureGap[];
}

type PricedLine = { itemId: string | null; netMinor: number; taxCode: string | null; supplyDate: string | null };

const atMost = (a: Exact, b: Exact): Exact => (isMore(a, b) ? b : a);
const orNothing = (a: Exact): Exact => (a.num < 0n ? NOTHING : a);
const some = (a: Exact): boolean => a.num > 0n;

/** An order with its lines and what issued invoices bill of each (less what issued credit notes gave back). */
interface OrderState {
  order: SalesOrderRow;
  lines: SoLineRow[];
  billed: Map<string, Exact>;
}

/** The statuses in which an order can still hold something nobody billed. */
const OPEN_ORDER = `('confirmed', 'partially_delivered', 'delivered')`;
const isOpenOrder = (status: string): boolean => status !== 'draft' && status !== 'cancelled';

/** The lines and the issued links of these orders, each in one statement, whatever their number. */
function statesOf(ctx: WorkspaceContext, orders: readonly SalesOrderRow[]): Map<string, OrderState> {
  const states = new Map<string, OrderState>(orders.map((order) => [order.id, { order, lines: [], billed: new Map() }]));
  if (orders.length === 0) return states;
  const ids = JSON.stringify([...states.keys()]);
  const lines = ctx.store.db
    .prepare('SELECT * FROM so_line WHERE workspace_id = ? AND sales_order_id IN (SELECT value FROM json_each(?)) ORDER BY sales_order_id, sort, rowid')
    .all(ctx.workspaceId, ids) as SoLineRow[];
  for (const l of lines) states.get(l.sales_order_id)?.lines.push(l);
  const links = ctx.store.db
    .prepare(
      `SELECT l.so_line_id AS soLineId, l.qty, d.type = 'credit_note' AS credit, dl.quantity_milli AS quantityMilli, dl.item_id AS itemId, dl.unit_num AS unitNum, dl.unit_den AS unitDen
         FROM so_line sl
         JOIN so_line_invoice l ON l.workspace_id = sl.workspace_id AND l.so_line_id = sl.id
         JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
         JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.invoice_id AND dl.id = l.invoice_line_id
        WHERE sl.workspace_id = ? AND sl.sales_order_id IN (SELECT value FROM json_each(?)) AND d.status NOT IN ('draft', 'cancelled')`,
    )
    .all(ctx.workspaceId, ids) as (LinkQty & { soLineId: string })[];
  const byLine = new Map<string, LinkQty[]>();
  for (const l of links) byLine.set(l.soLineId, [...(byLine.get(l.soLineId) ?? []), l]);
  for (const state of states.values()) {
    for (const l of state.lines) state.billed.set(l.id, sumLinks(byLine.get(l.id) ?? [], unitOfLine(l)));
  }
  return states;
}

const unitOfLine = (l: SoLineRow) => ({ itemId: l.item_id, unitNum: l.unit_num ?? null, unitDen: l.unit_den ?? null });

/** The quantities of one order line nothing bills yet: all of it, and the part of it that is delivered. */
function unbilledOf(state: OrderState, line: SoLineRow): { rest: Exact; delivered: Exact } {
  const billed = state.billed.get(line.id) ?? NOTHING;
  const rest = orNothing(lessExact(whole(line.qty), billed));
  return { rest, delivered: atMost(orNothing(lessExact(whole(line.delivered_qty), billed)), rest) };
}

/** The priced lines of what is left of an order: `pick` says which of the two quantities. */
function restLines(ctx: WorkspaceContext, state: OrderState, pick: 'rest' | 'delivered', today: string): PricedLine[] {
  const { order, lines } = state;
  const day = (l: SoLineRow) => l.supply_date ?? order.supply_date ?? today;
  const out: PricedLine[] = [];
  const goods = lines.filter((l) => !isChargeLine(l));
  for (const l of goods) {
    const quantity = unbilledOf(state, l)[pick];
    if (some(quantity)) out.push({ itemId: l.item_id, netMinor: valueOf(quantity, l.unit_price_rappen), taxCode: l.tax_code, supplyDate: day(l) });
  }
  if (goods.length === 0) return out;
  // A charge (shipping, packing) follows its goods' VAT codes; what is left of it, by quantity, is left of every part.
  const firstDay = day(goods[0] as SoLineRow);
  for (const part of orderChargeParts(ctx, lines)) {
    const quantity = unbilledOf(state, part.line)[pick];
    if (!some(quantity) || part.line.qty <= 0) continue;
    const share: Exact = { num: quantity.num * BigInt(part.qty), den: quantity.den * BigInt(part.line.qty) };
    out.push({ itemId: part.line.item_id, netMinor: valueOf(share, part.unitPriceMinor ?? part.line.unit_price_rappen), taxCode: part.taxCode, supplyDate: firstDay });
  }
  return out;
}

const netOf = (lines: readonly PricedLine[]): number => lines.reduce((n, l) => n + l.netMinor, 0);

/** An amount in the base currency at the stored rate, else at the rate an invoice of today takes; null when there is none. */
function inBase(ctx: WorkspaceContext, currency: string, stored: string | null, minor: number): number | null {
  if (currency === baseCurrencyOf(ctx)) return minor;
  let rate = stored;
  if (rate === null) {
    const r = resolveFxRate(ctx, { currency, date: bookToday(ctx) });
    if (r.ok) rate = r.resolved.rate;
  }
  const scaled = rate === null ? null : parseRate(rate);
  return scaled === null ? null : convertMinor(minor, scaled);
}

interface OrderDocument {
  id: string;
  number: string | null;
  status: string;
  currency: string;
  supply_date: string | null;
}

/** A10 orders that still stand: confirmed ones, and one whose invoice is still a draft. */
const OPEN_ORDER_DOCUMENT = `d.type = 'order' AND d.status NOT IN ('draft', 'cancelled')
  AND (d.status <> 'converted' OR EXISTS (SELECT 1 FROM document c WHERE c.workspace_id = d.workspace_id AND c.source_document_id = d.id AND c.status = 'draft'))`;

function documentLinesOf(ctx: WorkspaceContext, documentId: string, day: string): (PricedLine & { id: string })[] {
  return ctx.store.db
    .prepare(
      `SELECT dl.id, dl.item_id AS itemId, dl.line_total_minor AS netMinor, dl.tax_code AS taxCode, COALESCE(dl.supply_date, ?) AS supplyDate
         FROM document_line dl
        WHERE dl.workspace_id = ? AND dl.document_id = ? AND COALESCE(dl.optional, 0) = 0
        ORDER BY dl.position`,
    )
    .all(day, ctx.workspaceId, documentId) as (PricedLine & { id: string })[];
}

// --- An invoice against the orders it bills --------------------------------------------------------

interface InvoiceRow {
  id: string;
  type: string;
  currency: string;
  supply_date: string | null;
  source_document_id: string | null;
}

/** One line of an invoice that bills an order line. */
interface LinkedLine extends LinkQty {
  invoiceLineId: string;
  soLineId: string;
  salesOrderId: string;
  priceMinor: number;
}

function linkedLinesOf(ctx: WorkspaceContext, documentId: string): LinkedLine[] {
  return ctx.store.db
    .prepare(
      `SELECT l.invoice_line_id AS invoiceLineId, l.so_line_id AS soLineId, sl.sales_order_id AS salesOrderId, l.qty, 0 AS credit, dl.unit_price_minor AS priceMinor,
              dl.quantity_milli AS quantityMilli, dl.item_id AS itemId, dl.unit_num AS unitNum, dl.unit_den AS unitDen
         FROM so_line_invoice l
         JOIN so_line sl ON sl.workspace_id = l.workspace_id AND sl.id = l.so_line_id
         JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.invoice_id AND dl.id = l.invoice_line_id
        WHERE l.workspace_id = ? AND l.invoice_id = ?
        ORDER BY dl.position, l.rowid`,
    )
    .all(ctx.workspaceId, documentId) as LinkedLine[];
}

/**
 * What the drafts judged so far already take from the orders of one customer, so two drafts of one order never rest on
 * the same pieces. `customer` is the merge identity whose orders the figure holds.
 */
class OrderCover {
  private readonly taken = new Map<string, Exact>();
  private readonly takenOfDocument = new Map<string, number>();
  private readonly states = new Map<string, OrderState>();

  constructor(
    private readonly ctx: WorkspaceContext,
    private readonly customer: readonly string[],
    states: ReadonlyMap<string, OrderState> = new Map(),
  ) {
    for (const [id, state] of states) this.states.set(id, state);
  }

  private stateOf(orderId: string): OrderState | null {
    let state = this.states.get(orderId);
    if (state === undefined) {
      const order = this.ctx.store.db.prepare('SELECT * FROM sales_order WHERE workspace_id = ? AND id = ?').get(this.ctx.workspaceId, orderId) as SalesOrderRow | undefined;
      if (order === undefined) return null;
      state = statesOf(this.ctx, [order]).get(orderId) as OrderState;
      this.states.set(orderId, state);
    }
    return state;
  }

  /** Whether the figure holds this order: it stands, it is this customer's, and it could be converted. */
  private counts(state: OrderState | null): state is OrderState {
    if (state === null || !isOpenOrder(state.order.status) || state.order.contact_id === null || !this.customer.includes(state.order.contact_id)) return false;
    const lines = restLines(this.ctx, state, 'rest', bookToday(this.ctx));
    const total = salesLineTotals(this.ctx, lines);
    return total !== null && inBase(this.ctx, state.order.currency, state.order.fx_rate, total.grossMinor) !== null;
  }

  numberOf(orderId: string): string | null {
    return this.stateOf(orderId)?.order.number ?? null;
  }

  /**
   * What this invoice bills above what the orders count for it, gross in the base currency: its own amount, less the
   * part of each order it takes the place of. A line at the order's price within the order's open quantity takes the
   * place of exactly itself, so an ordinary invoice of an order is above it by nothing.
   */
  above(d: InvoiceRow): AddedAmount {
    const day = d.supply_date ?? bookToday(this.ctx);
    const lines = documentLinesOf(this.ctx, d.id, day);
    const links = linkedLinesOf(this.ctx, d.id);
    const byOrder = new Map<string, LinkedLine[]>();
    const seen = new Set<string>();
    for (const l of links) {
      if (seen.has(l.invoiceLineId)) continue;
      seen.add(l.invoiceLineId);
      byOrder.set(l.salesOrderId, [...(byOrder.get(l.salesOrderId) ?? []), l]);
    }
    const own = amountOf(this.ctx, d.currency, null, lines.filter((l) => !seen.has(l.id)));
    if (own.minor === null) return own;
    let sum = own.minor - this.coveredByDocument(d, own.minor);
    const priced = new Map(lines.map((l) => [l.id, l]));
    for (const [orderId, group] of byOrder) {
      const bills = amountOf(this.ctx, d.currency, null, group.flatMap((l) => priced.get(l.invoiceLineId) ?? []));
      if (bills.minor === null) return bills;
      sum += bills.minor;
      const state = this.stateOf(orderId);
      if (!this.counts(state)) continue;
      const held = this.held(state, d.currency, group, priced);
      sum -= amountOf(this.ctx, state.order.currency, state.order.fx_rate, held).minor ?? 0;
    }
    return { minor: Math.max(0, sum) };
  }

  /** What the order counts for exactly the pieces these lines bill, as priced lines; those pieces are taken afterwards. */
  private held(state: OrderState, currency: string, group: readonly LinkedLine[], priced: ReadonlyMap<string, PricedLine>): PricedLine[] {
    const out: PricedLine[] = [];
    const sameMoney = currency === state.order.currency;
    const byLine = new Map<string, LinkedLine[]>();
    for (const l of group) if (priced.has(l.invoiceLineId)) byLine.set(l.soLineId, [...(byLine.get(l.soLineId) ?? []), l]);
    for (const [soLineId, bills] of byLine) {
      const order = state.lines.find((l) => l.id === soLineId);
      if (order === undefined) continue;
      const unit = unitOfLine(order);
      const chargeNet = bills.reduce((n, l) => n + (priced.get(l.invoiceLineId) as PricedLine).netMinor, 0);
      let left = orNothing(lessExact(unbilledOf(state, order).rest, this.taken.get(soLineId) ?? NOTHING));
      let used = NOTHING;
      let chargeHeld = 0;
      for (const l of bills) {
        const line = priced.get(l.invoiceLineId) as PricedLine;
        const quantity = sameFactor(l, unit) ? whole(l.qty) : exactInUnit(l, unit);
        const part = atMost(orNothing(quantity), left);
        left = lessExact(left, part);
        used = addExact(used, part);
        if (isChargeLine(order)) {
          chargeHeld = valueOf(used, order.unit_price_rappen);
        } else if (some(part)) {
          const itself = sameMoney && !isMore(quantity, part) && samePriceAcrossUnits(l, { ...unit, priceMinor: order.unit_price_rappen });
          out.push({ itemId: line.itemId, netMinor: itself ? line.netMinor : valueOf(part, order.unit_price_rappen), taxCode: order.tax_code, supplyDate: line.supplyDate });
        }
      }
      if (isChargeLine(order)) {
        // A charge is split over the codes of its goods, each part to the Rappen: the whole of it is compared.
        let rest = sameMoney && chargeNet <= chargeHeld + bills.length ? chargeNet : chargeHeld;
        for (const l of bills) {
          const line = priced.get(l.invoiceLineId) as PricedLine;
          const netMinor = Math.min(line.netMinor, rest);
          if (netMinor > 0) out.push({ ...line, netMinor });
          rest -= netMinor;
        }
      }
      this.taken.set(soLineId, addExact(this.taken.get(soLineId) ?? NOTHING, used));
    }
    return out;
  }

  /** How much of `minor` the older kind of order (A10) this invoice was made from already counts. */
  coveredByDocument(d: Pick<InvoiceRow, 'type' | 'source_document_id'>, minor: number): number {
    if (d.type !== 'invoice' || d.source_document_id === null) return 0;
    const marks = this.customer.map(() => '?').join(', ');
    const source = this.ctx.store.db
      .prepare(`SELECT d.id, d.currency, d.supply_date FROM document d WHERE d.workspace_id = ? AND d.id = ? AND d.contact_id IN (${marks}) AND ${OPEN_ORDER_DOCUMENT}`)
      .get(this.ctx.workspaceId, d.source_document_id, ...this.customer) as OrderDocument | undefined;
    if (source === undefined) return 0;
    const counted = amountOf(this.ctx, source.currency, null, documentLinesOf(this.ctx, source.id, source.supply_date ?? bookToday(this.ctx))).minor ?? 0;
    const taken = this.takenOfDocument.get(source.id) ?? 0;
    const covered = Math.min(minor, Math.max(0, counted - taken));
    this.takenOfDocument.set(source.id, taken + covered);
    return covered;
  }
}

/** The draft invoices of one customer that bill an order, in the order they were written. */
function draftsOfOrders(ctx: WorkspaceContext, customer: readonly string[]): InvoiceRow[] {
  const marks = customer.map(() => '?').join(', ');
  return ctx.store.db
    .prepare(
      `SELECT d.id, d.type, d.currency, d.supply_date, d.source_document_id FROM document d
        WHERE d.workspace_id = ? AND d.type = 'invoice' AND d.status = 'draft' AND d.contact_id IN (${marks})
          AND (EXISTS (SELECT 1 FROM so_line_invoice l WHERE l.workspace_id = d.workspace_id AND l.invoice_id = d.id)
            OR EXISTS (SELECT 1 FROM document s WHERE s.workspace_id = d.workspace_id AND s.id = d.source_document_id AND s.type = 'order'))
        ORDER BY d.rowid`,
    )
    .all(ctx.workspaceId, ...customer) as InvoiceRow[];
}

// --- The figure ------------------------------------------------------------------------------------

/** One customer's part of items somebody collected already (`openItemsToday`): the same rows and sum `customerBalance` answers. */
function ofCustomer(open: { asOf: string; items: readonly OpenItem[] }, customerId: string): { asOf: string; items: OpenItem[]; baseTotalOpenMinor: number } {
  const items = open.items.filter((i) => i.customerId === customerId);
  return { asOf: open.asOf, items, baseTotalOpenMinor: items.reduce((n, i) => n + i.baseOpenMinor, 0) };
}

/**
 * What a customer owes and has on order (US-C00.37). `customerId` may name a merged contact: the survivor answers.
 * `without` leaves one draft out: the document that is being judged stands beside the figure, never inside it.
 */
export function exposureOf(ctx: WorkspaceContext, contactId: string, without?: string, open?: { asOf: string; items: readonly OpenItem[] }): Exposure | Err {
  const contact = resolveContactRef(ctx, contactId);
  if (contact === null || contact.name === null) return err('not_found', { contactId });
  const balance = open === undefined ? customerBalance(ctx, { customerId: contact.id }) : ofCustomer(open, contact.id);
  if ('ok' in balance && !balance.ok) return balance as Err;
  const { items, asOf, baseTotalOpenMinor } = balance as unknown as { items: OpenItem[]; asOf: string; baseTotalOpenMinor: number };
  const parkedMinor = items.filter((i) => i.kind === 'on_account').reduce((n, i) => n + i.baseOpenMinor, 0);

  const today = bookToday(ctx);
  // A merge moves the open orders to the survivor; asking for the whole identity costs nothing and misses none.
  const identity = mergeIdentityRows(ctx, contact.id);
  const marks = identity.map(() => '?').join(', ');
  const orders: ExposureOrder[] = [];
  const aboveOrder: ExposureAbove[] = [];
  const notConverted: ExposureGap[] = [];

  const add = (row: { kind: ExposureOrder['kind']; id: string; number: string | null; status: string; currency: string }, rate: string | null, all: PricedLine[], delivered: PricedLine[]): void => {
    if (all.length === 0) return;
    const gap = (reason: ExposureGap['reason']) => notConverted.push({ kind: row.kind, id: row.id, number: row.number, currency: row.currency, netMinor: netOf(all), reason });
    const total = salesLineTotals(ctx, all);
    const part = delivered.length === 0 ? { grossMinor: 0 } : salesLineTotals(ctx, delivered);
    if (total === null || part === null) {
      gap('vat_unknown');
      return;
    }
    const totalBase = inBase(ctx, row.currency, rate, total.grossMinor);
    const deliveredBase = inBase(ctx, row.currency, rate, part.grossMinor);
    if (totalBase === null || deliveredBase === null) {
      gap('no_rate');
      return;
    }
    // The ordered part is what is left of the whole, so the two always add up to it.
    orders.push({
      ...row,
      deliveredGrossMinor: part.grossMinor,
      orderedGrossMinor: total.grossMinor - part.grossMinor,
      deliveredMinor: deliveredBase,
      orderedMinor: totalBase - deliveredBase,
    });
  };

  const salesOrders = ctx.store.db
    .prepare(`SELECT * FROM sales_order WHERE workspace_id = ? AND status IN ${OPEN_ORDER} AND contact_id IN (${marks}) ORDER BY order_date, rowid`)
    .all(ctx.workspaceId, ...identity) as SalesOrderRow[];
  const states = statesOf(ctx, salesOrders);
  for (const state of states.values()) {
    const { order } = state;
    add({ kind: 'sales_order', id: order.id, number: order.number, status: order.status, currency: order.currency }, order.fx_rate, restLines(ctx, state, 'rest', today), restLines(ctx, state, 'delivered', today));
  }
  const orderDocuments = ctx.store.db
    .prepare(`SELECT d.id, d.number, d.status, d.currency, d.supply_date FROM document d WHERE d.workspace_id = ? AND d.contact_id IN (${marks}) AND ${OPEN_ORDER_DOCUMENT} ORDER BY d.created_at, d.rowid`)
    .all(ctx.workspaceId, ...identity) as OrderDocument[];
  for (const d of orderDocuments) {
    // This older kind of order knows no delivery and stores no rate: all of it is on order.
    add({ kind: 'document', id: d.id, number: d.number, status: d.status, currency: d.currency }, null, documentLinesOf(ctx, d.id, d.supply_date ?? today), []);
  }
  const cover = new OrderCover(ctx, identity, states);
  for (const d of draftsOfOrders(ctx, identity)) {
    if (d.id === without) continue;
    const { minor } = cover.above(d);
    if (minor === 0) continue;
    const billed = linkedLinesOf(ctx, d.id)[0];
    if (minor === null) {
      // It cannot be said, like the order it bills: named once, by the order if that is named already.
      if (!notConverted.some((g) => g.id === billed?.salesOrderId || g.id === d.source_document_id)) {
        const reason = inBase(ctx, d.currency, null, 1) === null ? 'no_rate' : 'vat_unknown';
        notConverted.push({ kind: 'document', id: d.id, number: null, currency: d.currency, netMinor: netOf(documentLinesOf(ctx, d.id, d.supply_date ?? today)), reason });
      }
      continue;
    }
    const orderNumber = billed === undefined ? (orderDocuments.find((o) => o.id === d.source_document_id)?.number ?? null) : cover.numberOf(billed.salesOrderId);
    aboveOrder.push({ documentId: d.id, orderNumber, minor });
  }

  const deliveredMinor = orders.reduce((n, o) => n + o.deliveredMinor, 0);
  const orderedMinor = orders.reduce((n, o) => n + o.orderedMinor, 0);
  const aboveOrderMinor = aboveOrder.reduce((n, o) => n + o.minor, 0);
  return {
    customerId: contact.id,
    mergedFrom: contact.mergedFrom ?? null,
    customerName: contact.name,
    asOf,
    baseCurrency: baseCurrencyOf(ctx),
    owedMinor: baseTotalOpenMinor - parkedMinor,
    parkedMinor,
    deliveredMinor,
    orderedMinor,
    aboveOrderMinor,
    totalMinor: baseTotalOpenMinor + deliveredMinor + orderedMinor + aboveOrderMinor,
    complete: notConverted.length === 0,
    items,
    orders,
    aboveOrder,
    notConverted,
  };
}

/** `contacts_exposure`: the figure with its parts and their documents. */
export function customerExposure(ctx: WorkspaceContext, input: { contactId: string }): Result {
  const e = exposureOf(ctx, input.contactId);
  if ('ok' in e) return e;
  return ok({ ...e, amounts: 'gross' });
}

// --- What a document adds to it --------------------------------------------------------------------

/** What a document would add to the figure, in the base currency; null when it cannot be said. */
export interface AddedAmount {
  minor: number | null;
}

/** The lines of a document that does not exist yet, in its own currency. */
export function amountOfLines(ctx: WorkspaceContext, input: { currency: string; supplyDate?: string | null | undefined; rate?: string | null; lines: readonly { itemId?: string | null; quantityMilli?: number; unitPriceMinor?: number | null; taxCode?: string | null; supplyDate?: string | null; optional?: unknown }[] }): AddedAmount {
  const today = bookToday(ctx);
  return amountOf(
    ctx,
    input.currency,
    input.rate ?? null,
    input.lines
      .filter((l) => l.optional !== true)
      .map((l) => ({
        itemId: l.itemId ?? null,
        netMinor: lineGross(l.quantityMilli ?? 1000, l.unitPriceMinor ?? 0),
        taxCode: l.taxCode ?? null,
        supplyDate: l.supplyDate ?? input.supplyDate ?? today,
      })),
  );
}

function amountOf(ctx: WorkspaceContext, currency: string, rate: string | null, lines: readonly PricedLine[]): AddedAmount {
  if (netOf(lines) === 0) return { minor: 0 };
  const totals = salesLineTotals(ctx, lines);
  return { minor: totals === null ? null : inBase(ctx, currency, rate, totals.grossMinor) };
}

/**
 * What issuing this stored document would add to the figure of this customer: its amount, less what one of their orders
 * counts for the same pieces. The other drafts of the same orders take their part first, as the figure counts them.
 */
export function amountOfDocument(ctx: WorkspaceContext, documentId: string, contactId: string): AddedAmount {
  const d = ctx.store.db.prepare('SELECT id, type, currency, supply_date, source_document_id FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as InvoiceRow | undefined;
  if (d === undefined) return { minor: 0 };
  if (d.type !== 'invoice') return amountOf(ctx, d.currency, null, documentLinesOf(ctx, d.id, d.supply_date ?? bookToday(ctx)));
  const customer = mergeIdentityRows(ctx, resolveContactRef(ctx, contactId)?.id ?? contactId);
  const cover = new OrderCover(ctx, customer);
  for (const other of draftsOfOrders(ctx, customer)) if (other.id !== d.id) cover.above(other);
  return cover.above(d);
}

/** What a new invoice of an A10 order would add: its lines, less what that order counts. */
export function amountOfConversion(ctx: WorkspaceContext, contactId: string, orderDocumentId: string, toType: string, bills: AddedAmount): AddedAmount {
  if (bills.minor === null) return bills;
  const customer = mergeIdentityRows(ctx, resolveContactRef(ctx, contactId)?.id ?? contactId);
  return { minor: bills.minor - new OrderCover(ctx, customer).coveredByDocument({ type: toType, source_document_id: orderDocumentId }, bills.minor) };
}

/** What is open of this sales order: confirming it adds all of it, at the rate stored on it, else today's. */
export function amountOfSalesOrder(ctx: WorkspaceContext, order: SalesOrderRow): AddedAmount {
  const state = statesOf(ctx, [order]).get(order.id) as OrderState;
  return amountOf(ctx, order.currency, order.fx_rate, restLines(ctx, state, 'rest', bookToday(ctx)));
}
