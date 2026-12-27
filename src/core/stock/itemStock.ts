/**
 * D01 §13 (item plan slice A07): THE ONE READ of an item's quantities, «Am Lager», «Gesperrt», «Verwendbar»,
 * «Reserviert», «Frei», «Bestellt», «Eingang in Prüfung». Every screen and the agent ask it, so
 * one word is one number everywhere (`docs/ux/artikel-woerter.md`). It stores nothing and posts nothing.
 *
 * Every figure says what kind it is (`actual` from bookings, `calculated` from other figures) and carries its parts:
 * the places, the lots, the orders and the suppliers' orders it is the sum of. `qty` is whole main units.
 *
 *  - FREE IS USABLE LESS RESERVED AND MAY BE BELOW ZERO (D318): more is promised than is there, and by how much is the
 *    figure. It is never floored, and the company's free is never the sum of places.
 *  - ON ORDER is per line ordered less booked in less waiting for inspection, never below zero (an over-delivery of one
 *    order takes nothing from another), of sent orders only, without framework agreements and direct deliveries.
 *  - IN INSPECTION arrived and is not on hand yet: it is in no other figure.
 *  - FREE ON A DAY is the smallest stock from that day on, with arrivals and orders on their days, so a later promise is
 *    never sold twice. An order whose goods are late, or have no day, is named and not counted.
 *
 * §H-TENANT: every query scopes to the workspace. The names of customers and their orders need `read_sales`; without
 * it the figure stays and its parts are withheld.
 */

import { lotDay } from '../inventory/lotDay.js';
import { readAsks } from '../inventory/lotReservationRows.js';
import type { AskRow } from '../inventory/lotReservationRows.js';
import { shareLots } from '../inventory/lotShares.js';
import type { LotReservationMode, LotShare } from '../inventory/lotShares.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { bookToday, isCalendarDay } from '../time/day.js';
import { bringsStockSql, needCountsOnceSql } from '../purchase/openOrders.js';
import { openDropshipMilli } from '../purchase/poW3.js';
import { toStockMilli, unitFactor } from '../sales/itemUnits.js';
import { dayOptions } from '../sales/orderDays.js';
import { daysNeeded } from '../sales/customerDaysLeft.js';

/** `order_confirmed` (default): the open quantity of confirmed orders is reserved. `off`: nothing is. */
export const RESERVATION_SETTING = 'stock.reservation';
/** US-J01.19: `off`, `named` (only what a person names) or `first_expired` (the rest is planned; default in a new book). */
export const LOT_RESERVATION_SETTING = 'stock.lot_reservation';
/** Days after which goods in inspection are counted on (default 1); what an answer «free on» assumes, and says. */
export const INSPECTION_DAYS_SETTING = 'stock.inspection_days';

export interface PlacePart {
  locationId: string;
  name: string;
  warehouseId: string | null;
  onHand: number;
  blocked: number;
  usable: number;
}
export interface BlockedPart {
  lotId: string | null;
  serialId: string | null;
  number: string;
  /** `archived`: a lot or a serial taken out of use while goods of it were still here. */
  reason: 'held' | 'expired' | 'scrapped' | 'archived' | 'day_unreadable';
  locationId: string;
  qty: number;
}
/** Usable goods with a last day: they leave the usable stock on the day after it. */
export interface ExpiringPart {
  lotId: string;
  number: string;
  /** The last day they may be used. */
  expiry: string;
  qty: number;
}
/** A movement booked with a day after today: not on the shelf yet, and named beside the figures. */
export interface LaterPart {
  day: string;
  qty: number;
  lotId: string | null;
  number: string | null;
  expiry: string | null;
}
export interface ReservedPart {
  salesOrderId: string;
  number: string;
  soLineId: string;
  contactId: string | null;
  contactName: string | null;
  qty: number;
  /** The day the goods are due: the line's supply day, else the order's expected day, else the order's own day. */
  day: string;
  /** `line_promised` (US-D03.37): the line's own promised day, while `sales_orders.line_dates` is on. */
  dayFrom: 'line_promised' | 'line' | 'order_expected' | 'order_supply' | 'order_date';
}
export interface OnOrderPart {
  poId: string;
  number: string;
  supplierContactId: string;
  supplierName: string | null;
  qty: number;
  /** The day the goods are expected; null when the order names none. */
  day: string | null;
}
export interface InspectionPart {
  grId: string;
  number: string;
  poId: string;
  locationId: string | null;
  receivedAt: string;
  qty: number;
  lotId: string | null;
  lotNumber: string | null;
  expiry: string | null;
  /** The goods wait in a held or expired lot: accepting them makes them blocked, so nothing counts on them. */
  lotBlocked: boolean;
}

/** Everything the figures are made of, read once. */
export interface StockFacts {
  item: { id: string; name: string; sku: string | null; unit: string | null; reorderPointQty: number | null; archived: boolean };
  today: string;
  places: PlacePart[];
  blockedParts: BlockedPart[];
  reservedParts: ReservedPart[];
  onOrderParts: OnOrderPart[];
  /** Orders to suppliers that are not sent yet: in no figure, named beside «on order». */
  draftParts: OnOrderPart[];
  inspectionParts: InspectionPart[];
  expiringParts: ExpiringPart[];
  laterParts: LaterPart[];
  onHand: number;
  blocked: number;
  usable: number;
  reserved: number;
  free: number;
  onOrder: number;
  inDraft: number;
  inInspection: number;
  /** The part of `inInspection` that becomes usable when it is accepted. */
  inspectionUsable: number;
  /** What the movements booked for later days change. */
  later: number;
  /** US-J01.21: the goods of a lot that a person named for an order line. */
  namedParts: NamedPart[];
  /** What is reserved and no lot covers; null for an item without lots and while lots are not reserved. */
  reservedWithoutLot: number | null;
}

/** Goods of one lot that are kept for one order line. */
export interface NamedPart {
  soLineId: string;
  salesOrderId: string;
  lotId: string;
  number: string;
  expiry: string | null;
  qty: number;
}

const sum = (rows: readonly { qty: number }[]): number => rows.reduce((n, r) => n + r.qty, 0);

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

interface ItemRow {
  id: string;
  name: string;
  item_sku: string | null;
  unit: string | null;
  reorder_point_qty: number | null;
  track_stock: number;
  archived: number;
  tracking_mode: string | null;
}

/** The loaders below take one item, or null for every item of the book: one statement either way, one rule for both. */
const only = (itemId: string | null): string[] => (itemId === null ? [] : [itemId]);

interface Shelf {
  places: PlacePart[];
  blockedParts: BlockedPart[];
  expiringParts: ExpiringPart[];
}

/** The words `stock.expired_lot` judges an issue by (`lotIssueWarning`), held or past its last day, and a lot out of use. */
export const lotState = (status: string | null, expiry: string | null, day: string): 'held' | 'expired' | 'archived' | 'day_unreadable' | null =>
  status === 'held' ? 'held' : status === 'closed' || status === 'archived' ? 'archived' : lotDay(expiry).unreadable ? 'day_unreadable' : status === 'expired' || (expiry !== null && expiry < day) ? 'expired' : null;

/** On hand per place on the evening of `day`, and the part of it that nobody may use. */
function shelf(ctx: WorkspaceContext, itemId: string, day: string): Shelf {
  return shelves(ctx, itemId, day).get(itemId) ?? { places: [], blockedParts: [], expiringParts: [] };
}

function shelves(ctx: WorkspaceContext, itemId: string | null, day: string): Map<string, Shelf> {
  const rows = ctx.store.db
    .prepare(
      `SELECT m.item_id AS itemId, m.location_id AS locationId, l.name AS name, l.warehouse_id AS warehouseId, m.lot_id AS lotId,
              lot.number AS number, lot.status AS status, substr(lot.expiry_date, 1, 10) AS expiry,
              CASE WHEN serial.status IN ('scrapped', 'archived') THEN serial.id END AS outId, CASE WHEN serial.status IN ('scrapped', 'archived') THEN serial.number END AS outNumber,
              CASE WHEN serial.status IN ('scrapped', 'archived') THEN serial.status END AS outStatus,
              SUM(m.qty) AS qty
         FROM stock_movement m
         JOIN stock_location l ON l.workspace_id = m.workspace_id AND l.id = m.location_id
         LEFT JOIN lot ON lot.workspace_id = m.workspace_id AND lot.id = m.lot_id
         LEFT JOIN serial ON serial.workspace_id = m.workspace_id AND serial.id = m.serial_id
        WHERE m.workspace_id = ? ${itemId === null ? '' : 'AND m.item_id = ?'} AND substr(m.moved_at, 1, 10) <= ?
        GROUP BY m.item_id, m.location_id, m.lot_id, outId
        ORDER BY l.name, l.id, lot.number, m.lot_id, outNumber`,
    )
    .all(ctx.workspaceId, ...only(itemId), day) as {
    itemId: string; locationId: string; name: string; warehouseId: string | null; lotId: string | null; number: string | null; status: string | null; expiry: string | null;
    outId: string | null; outNumber: string | null; outStatus: 'scrapped' | 'archived' | null; qty: number;
  }[];
  const out = new Map<string, Shelf>();
  for (const r of rows) {
    const own = out.get(r.itemId) ?? { places: [], blockedParts: [], expiringParts: [] };
    out.set(r.itemId, own);
    let place = own.places.find((p) => p.locationId === r.locationId);
    if (place === undefined) own.places.push((place = { locationId: r.locationId, name: r.name, warehouseId: r.warehouseId, onHand: 0, blocked: 0, usable: 0 }));
    place.onHand += r.qty;
    if (r.qty <= 0) continue;
    const reason = r.outStatus !== null ? r.outStatus : r.lotId === null ? null : lotState(r.status, r.expiry, day);
    if (reason !== null) {
      place.blocked += r.qty;
      own.blockedParts.push({ lotId: r.lotId, serialId: r.outId, number: r.outNumber ?? r.number ?? '', reason, locationId: r.locationId, qty: r.qty });
    } else if (r.lotId !== null && r.expiry !== null) {
      own.expiringParts.push({ lotId: r.lotId, number: r.number ?? '', expiry: r.expiry, qty: r.qty });
    }
  }
  for (const own of out.values()) for (const p of own.places) p.usable = p.onHand - p.blocked;
  return out;
}

/** What is booked for days after today, per day and lot, without the lots nobody may use. A transfer adds up to nothing. */
function bookedAhead(ctx: WorkspaceContext, itemId: string | null, today: string): (LaterPart & { itemId: string })[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT m.item_id AS itemId, substr(m.moved_at, 1, 10) AS day, m.lot_id AS lotId, lot.number AS number, lot.status AS status, substr(lot.expiry_date, 1, 10) AS expiry, SUM(m.qty) AS qty
         FROM stock_movement m
         LEFT JOIN lot ON lot.workspace_id = m.workspace_id AND lot.id = m.lot_id
        WHERE m.workspace_id = ? ${itemId === null ? '' : 'AND m.item_id = ?'} AND substr(m.moved_at, 1, 10) > ?
        GROUP BY m.item_id, substr(m.moved_at, 1, 10), m.lot_id
       HAVING SUM(m.qty) <> 0
        ORDER BY day, lot.number`,
    )
    .all(ctx.workspaceId, ...only(itemId), today) as (LaterPart & { itemId: string; status: string | null })[];
  return rows.filter((r) => lotState(r.status, r.expiry, r.day) === null).map(({ status: _s, ...r }) => r);
}

/**
 * The open lines of the confirmed orders in the order they are served: the due day first, ties by order number, then
 * by line. What a SENT direct delivery still brings to the customer is not taken from our shelf, so it is not reserved (a
 * draft brings nothing yet, and counting it would free goods by an act nobody approves); it is
 * counted in the sales line's own unit, as its receipt hands it over (`openDropshipMilli`), before the line's stamp converts.
 */
export function reservedLines(ctx: WorkspaceContext, itemId: string | null, alsoOrderId?: string): (ReservedPart & { itemId: string })[] {
  return linesInTurn(ctx, itemId, alsoOrderId).filter((r) => r.qty > 0).map(({ takable: _t, step: _s, ...r }) => r);
}

/** A line in its turn, with what it may take from lots: whole units of the order that are whole in the main unit too. */
export interface LineInTurn extends ReservedPart {
  itemId: string;
  takable: number;
  /** The main units of the smallest such quantity (a box of 12: 12; a box of 2.5: 5, two boxes). */
  step: number;
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/** The same lines with the ones that take nothing from the shelf: they keep their turn in the queue. */
export function linesInTurn(ctx: WorkspaceContext, itemId: string | null, alsoOrderId?: string): LineInTurn[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.id AS soLineId, l.item_id AS itemId, o.id AS salesOrderId, o.number AS number, o.contact_id AS contactId, c.name AS contactName,
              l.qty - l.delivered_qty AS openMilli, l.unit_num AS num, l.unit_den AS den,
              substr(l.promised_on, 1, 10) AS promised, substr(l.supply_date, 1, 10) AS lineDay, substr(o.expected_on, 1, 10) AS expected, substr(o.supply_date, 1, 10) AS supply,
              substr(o.order_date, 1, 10) AS ordered, l.sort AS sort
         FROM so_line l
         JOIN sales_order o ON o.workspace_id = l.workspace_id AND o.id = l.sales_order_id
         LEFT JOIN contact c ON c.workspace_id = o.workspace_id AND c.id = o.contact_id
        WHERE l.workspace_id = ? AND ${itemId === null ? 'l.item_id IS NOT NULL' : 'l.item_id = ?'} AND l.qty > l.delivered_qty
          AND (o.status NOT IN ('draft', 'cancelled') OR o.id = ?)`,
    )
    .all(ctx.workspaceId, ...only(itemId), alsoOrderId ?? '') as {
    soLineId: string; itemId: string; salesOrderId: string; number: string; contactId: string | null; contactName: string | null; openMilli: number; num: number | null; den: number | null;
    promised: string | null; lineDay: string | null; expected: string | null; supply: string | null; ordered: string; sort: number;
  }[];
  const direct = openDropshipMilli(ctx, undefined, true);
  // US-D03.37: the day promised for the line comes first; the day the customer asked for never moves the queue.
  const byLine = dayOptions(ctx).lines;
  const out = rows.map((r) => {
    // By the line's own stamp (2 boxes of 12 are 24 pieces). A stamp that leaves a fraction needs the next whole unit.
    const openMilli = Math.max(0, r.openMilli - (direct.get(r.soLineId) ?? 0));
    const [num, den] = [r.num ?? 1, r.den ?? 1];
    const stock = (openMilli * num) / den;
    const common = gcd(num, den);
    const [day, dayFrom] =
      byLine && r.promised !== null ? ([r.promised, 'line_promised'] as const)
      : r.lineDay !== null ? ([r.lineDay, 'line'] as const)
      : r.expected !== null ? ([r.expected, 'order_expected'] as const)
      : r.supply !== null ? ([r.supply, 'order_supply'] as const)
      : ([r.ordered, 'order_date'] as const);
    return {
      itemId: r.itemId, salesOrderId: r.salesOrderId, number: r.number, soLineId: r.soLineId, contactId: r.contactId, contactName: r.contactName,
      qty: Math.max(0, Math.ceil(stock / 1000)), day, dayFrom, sort: r.sort,
      takable: Math.floor(Math.floor(openMilli / 1000) / (den / common)) * (num / common), step: num / common,
    };
  });
  out.sort((a, b) => a.day.localeCompare(b.day) || a.number.localeCompare(b.number, 'de-CH', { numeric: true }) || a.sort - b.sort || a.soLineId.localeCompare(b.soLineId));
  return out.map(({ sort: _sort, ...r }) => r);
}

// --- lots: which line gets which (US-J01.19) -------------------------------------------------------------------------

/** How orders reserve lots. Where an order reserves nothing at all, it reserves no lot either. */
export function lotReservationMode(ctx: WorkspaceContext): LotReservationMode {
  return getSetting<string>(ctx, RESERVATION_SETTING) === 'off' ? 'off' : getSetting<LotReservationMode>(ctx, LOT_RESERVATION_SETTING);
}

export interface LotGoods {
  lotId: string;
  itemId: string;
  number: string;
  expiry: string | null;
  /** Why nobody may use the lot; null when they may. */
  blocked: ReturnType<typeof lotState>;
  /** The smaller of the stock today and the stock with everything booked ahead, whatever the lot's state. */
  stock: number;
  /** The part of it that may be reserved: nothing of a blocked lot. */
  goods: number;
}

/** Every lot that ever moved, of one item or of the book. A serial number out of use is no goods. */
export function lotGoods(ctx: WorkspaceContext, itemId: string | null, today: string): LotGoods[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT m.lot_id AS lotId, lot.item_id AS itemId, lot.number AS number, substr(lot.expiry_date, 1, 10) AS expiry, lot.status AS status,
              COALESCE(SUM(CASE WHEN substr(m.moved_at, 1, 10) <= ? THEN m.qty END), 0) AS here, SUM(m.qty) AS later
         FROM stock_movement m
         JOIN lot ON lot.workspace_id = m.workspace_id AND lot.id = m.lot_id
         LEFT JOIN serial ON serial.workspace_id = m.workspace_id AND serial.id = m.serial_id
        WHERE m.workspace_id = ? ${itemId === null ? '' : 'AND m.item_id = ?'} AND (serial.id IS NULL OR serial.status NOT IN ('scrapped', 'archived'))
        GROUP BY m.lot_id`,
    )
    .all(today, ctx.workspaceId, ...only(itemId)) as { lotId: string; itemId: string; number: string; expiry: string | null; status: string; here: number; later: number }[];
  return rows.map(({ here, later, status, ...r }) => {
    const stock = Math.max(0, Math.min(here, later));
    const blocked = lotState(status, r.expiry, today);
    return { ...r, blocked, stock, goods: blocked === null ? stock : 0 };
  });
}

/** The lots, the open lines in their turn, what a person named and what each line gets. Everybody asks here. */
export interface LotSharing {
  mode: LotReservationMode;
  lines: LineInTurn[];
  lots: Map<string, LotGoods>;
  asks: AskRow[];
  shares: LotShare[];
}

const NOTHING_SHARED: LotSharing = { mode: 'off', lines: [], lots: new Map(), asks: [], shares: [] };

/** `named`: only what persons named, for a reader who plans nothing. `lines`: read already. */
export function lotSharing(ctx: WorkspaceContext, itemId: string | null, given: { only?: 'named'; lines?: LineInTurn[]; today?: string } = {}): LotSharing {
  const mode = lotReservationMode(ctx);
  if (mode === 'off') return NOTHING_SHARED;
  const asks = readAsks(ctx, { itemId });
  const open = asks.some((a) => a.ask > 0);
  if (given.only === 'named' && !open) return { ...NOTHING_SHARED, mode, asks };
  const today = given.today ?? bookToday(ctx);
  const lots = lotGoods(ctx, itemId, today);
  const lines = given.lines ?? (lots.length === 0 ? [] : linesInTurn(ctx, itemId));
  const lotsOf = new Map<string, LotGoods[]>();
  for (const l of lots) lotsOf.set(l.itemId, [...(lotsOf.get(l.itemId) ?? []), l]);
  const linesOf = new Map<string, LineInTurn[]>();
  for (const l of lines) if (lotsOf.has(l.itemId)) linesOf.set(l.itemId, [...(linesOf.get(l.itemId) ?? []), l]);
  // The days a customer needs are read once per customer.
  const needs = new Map<string | null, (itemId: string) => number>();
  const needed = (l: LineInTurn): number => {
    let of = needs.get(l.contactId);
    if (of === undefined) needs.set(l.contactId, (of = daysNeeded(ctx, l.contactId)));
    return of(l.itemId);
  };
  const shares: LotShare[] = [];
  for (const [item, own] of linesOf) {
    const wanted = own.map((l) => ({ soLineId: l.soLineId, takable: l.takable, step: l.step, lastsUntil: addDays(l.day < today ? today : l.day, needed(l)) }));
    shares.push(...shareLots(wanted, lotsOf.get(item) as LotGoods[], asks, given.only ?? mode));
  }
  return { mode, lines, lots: new Map(lots.map((l) => [l.lotId, l])), asks, shares };
}

/**
 * The day the goods of an order line are expected. A day the supplier confirmed counts before the day we wished for; a
 * line that names an even later day of its own keeps it. SQL over `pl` (po_line) and `po` (purchase_order).
 */
export const ARRIVAL_DAY_SQL = 'substr(COALESCE(MAX(pl.expected_on, po.confirmed_delivery_on), po.confirmed_delivery_on, pl.expected_on, po.expected_on), 1, 10)';

/** What the open orders to suppliers still bring into our stock, per order line, in main units. */
function openPurchases(ctx: WorkspaceContext, itemId: string | null, status: 'draft' | 'sent'): (OnOrderPart & { itemId: string })[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT pl.item_id AS itemId, po.id AS poId, po.number AS number, po.supplier_contact_id AS supplierContactId, c.name AS supplierName,
              ${ARRIVAL_DAY_SQL} AS day,
              (COALESCE(pl.qty_milli, pl.qty * 1000)
                - 1000 * pl.received_qty
                - 1000 * COALESCE((SELECT SUM(gl.qty) FROM goods_receipt_doc_line gl
                     JOIN goods_receipt_doc g ON g.workspace_id = gl.workspace_id AND g.id = gl.gr_id
                    WHERE gl.workspace_id = pl.workspace_id AND gl.po_line_id = pl.id AND g.status = 'posted' AND gl.inspection_status = 'pending'), 0)
              ) * MAX(COALESCE(pl.purchase_factor, 1), 1) AS openMilli
         FROM po_line pl
         JOIN purchase_order po ON po.workspace_id = pl.workspace_id AND po.id = pl.po_id
         LEFT JOIN contact c ON c.workspace_id = po.workspace_id AND c.id = po.supplier_contact_id
        WHERE pl.workspace_id = ? AND ${itemId === null ? 'pl.item_id IS NOT NULL' : 'pl.item_id = ?'} AND po.status = ? AND ${bringsStockSql('po')} AND ${needCountsOnceSql('po', 'pl')}
        ORDER BY day IS NULL, day, po.number, pl.sort, pl.id`,
    )
    .all(ctx.workspaceId, ...only(itemId), status) as (Omit<OnOrderPart, 'qty'> & { itemId: string; openMilli: number })[];
  return rows
    .map(({ openMilli, ...r }) => ({ itemId: r.itemId, poId: r.poId, number: r.number, supplierContactId: r.supplierContactId, supplierName: r.supplierName, qty: Math.max(0, Math.ceil(openMilli / 1000)), day: r.day }))
    .filter((r) => r.qty > 0);
}

/** Goods that arrived and wait for a decision, in main units, with the lot they would go into. */
function waitingForInspection(ctx: WorkspaceContext, itemId: string | null, today: string): (InspectionPart & { itemId: string })[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT gl.item_id AS itemId, g.id AS grId, g.number AS number, gl.po_id AS poId, COALESCE(gl.location_id, g.default_location_id) AS locationId,
              substr(g.received_at, 1, 10) AS receivedAt, SUM(gl.qty * MAX(COALESCE(pl.purchase_factor, 1), 1)) AS qty,
              gl.lot_id AS lotId, lot.number AS lotNumber, lot.status AS lotStatus, substr(lot.expiry_date, 1, 10) AS expiry
         FROM goods_receipt_doc_line gl
         JOIN goods_receipt_doc g ON g.workspace_id = gl.workspace_id AND g.id = gl.gr_id
         JOIN po_line pl ON pl.workspace_id = gl.workspace_id AND pl.id = gl.po_line_id
         JOIN purchase_order po ON po.workspace_id = pl.workspace_id AND po.id = pl.po_id
         LEFT JOIN lot ON lot.workspace_id = gl.workspace_id AND lot.id = gl.lot_id
        WHERE gl.workspace_id = ? AND ${itemId === null ? 'gl.item_id IS NOT NULL' : 'gl.item_id = ?'} AND g.status = 'posted' AND gl.inspection_status = 'pending' AND COALESCE(po.dropship, 0) = 0
        GROUP BY gl.item_id, g.id, gl.po_id, COALESCE(gl.location_id, g.default_location_id), gl.lot_id
        ORDER BY g.received_at, g.number, lot.number`,
    )
    .all(ctx.workspaceId, ...only(itemId)) as (Omit<InspectionPart, 'lotBlocked'> & { itemId: string; lotStatus: string | null })[];
  return rows.map(({ lotStatus, ...r }) => ({ ...r, lotBlocked: r.lotId !== null && lotState(lotStatus, r.expiry, today) !== null }));
}

/** The facts of one item today, or the refusal: another workspace's item is not found, a service has no stock. */
export function stockFacts(ctx: WorkspaceContext, itemId: unknown, today: string = bookToday(ctx)): StockFacts | { refusal: Result } {
  const item = typeof itemId !== 'string' || itemId.length === 0
    ? undefined
    : (ctx.store.db
        .prepare('SELECT id, name, item_sku, unit, reorder_point_qty, track_stock, archived, tracking_mode FROM item WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, itemId) as ItemRow | undefined);
  if (item === undefined) return { refusal: err('not_found', { itemId }) };
  if (item.track_stock !== 1) return { refusal: err('item_not_stockable', { itemId: item.id }) };
  const { places, blockedParts, expiringParts } = shelf(ctx, item.id, today);
  const bare = <T extends { itemId: string }>(rows: T[]): Omit<T, 'itemId'>[] => rows.map(({ itemId: _i, ...r }) => r);
  const reservedParts = getSetting<string>(ctx, RESERVATION_SETTING) === 'off' ? [] : bare(reservedLines(ctx, item.id));
  const onOrderParts = bare(openPurchases(ctx, item.id, 'sent'));
  const draftParts = bare(openPurchases(ctx, item.id, 'draft'));
  const inspectionParts = bare(waitingForInspection(ctx, item.id, today));
  const laterParts = bare(bookedAhead(ctx, item.id, today));
  const onHand = places.reduce((n, p) => n + p.onHand, 0);
  const blocked = sum(blockedParts);
  const usable = onHand - blocked;
  const reserved = sum(reservedParts);
  const followsLots = item.tracking_mode === 'lot' || item.tracking_mode === 'lot_and_serial';
  const sharing = followsLots ? lotSharing(ctx, item.id, { today }) : NOTHING_SHARED;
  const orderOf = new Map(sharing.lines.map((l) => [l.soLineId, l.salesOrderId]));
  const namedParts = sharing.shares.flatMap((s): NamedPart[] => {
    const lot = sharing.lots.get(s.lotId) as LotGoods;
    return s.named === 0 ? [] : [{ soLineId: s.soLineId, salesOrderId: orderOf.get(s.soLineId) as string, lotId: s.lotId, number: lot.number, expiry: lot.expiry, qty: s.named }];
  });
  return {
    namedParts,
    reservedWithoutLot: sharing.mode === 'off' ? null : reserved - sharing.shares.reduce((n, s) => n + s.named + s.planned, 0),
    item: { id: item.id, name: item.name, sku: item.item_sku, unit: item.unit, reorderPointQty: item.reorder_point_qty, archived: item.archived === 1 },
    today, places, blockedParts, reservedParts, onOrderParts, draftParts, inspectionParts, expiringParts, laterParts,
    onHand, blocked, usable, reserved, free: usable - reserved, onOrder: sum(onOrderParts), inDraft: sum(draftParts), inInspection: sum(inspectionParts),
    inspectionUsable: sum(inspectionParts.filter((i) => !i.lotBlocked)), later: sum(laterParts),
  };
}

// --- free on a day -----------------------------------------------------------------------------------------------

export interface StockEvent {
  day: string;
  qty: number;
  /** `expiry`: what is left of a lot on the day after its last one. `booked`: a movement booked for that day. */
  what: 'reserved' | 'arrival' | 'inspection' | 'expiry' | 'booked';
  number: string;
  id: string;
}
export interface NotCounted {
  what: 'arrival' | 'inspection';
  poId: string;
  number: string;
  qty: number;
  day: string | null;
  /** `expired_by_then`: the last day of the lot lies before the day the goods could be used. */
  reason: 'late' | 'no_day' | 'lot_blocked' | 'expired_by_then';
}
export interface TimelineDay {
  day: string;
  change: number;
  /** The usable stock at the end of the day. */
  stock: number;
  /** What may still be promised for it: the most that can leave on this day without any later day falling below zero. */
  free: number;
  events: StockEvent[];
}

/** Goods that come or go on a day. Goods with a last day leave the usable stock on the day after it. */
export interface StockFlow {
  day: string;
  qty: number;
  expiry?: string | null;
  lotId?: string | null;
  number?: string | null;
  /** The order line that takes the goods: it takes what is named for it first (`NamedPart`). */
  soLineId?: string;
}
interface Batch {
  expiry: string;
  lotId: string;
  number: string;
  qty: number;
}

/**
 * The usable stock at the end of each of `days` (ascending, every day a flow or an expiry falls on among them). Whatever
 * leaves takes the goods with the nearest last day first, so a lot loses only what nobody took by then; a movement booked
 * from a named lot takes that lot. Within a day: what expired goes, what comes arrives (what is owed is paid with the
 * nearest last day first), then what is due leaves. Goods that are past their last day when they come pay nothing.
 *
 * US-J01.21: what persons named for a line (`f.namedParts`) is set aside before anything else is taken. It is on the shelf
 * and in `stock`, and nobody else may count on it: `loose` is the stock without it. `own` is what is set aside for the
 * lines that ask (`mine`). Goods set aside past their last day are lost like any others, and their line then takes what
 * is left.
 */
export function runStock(
  f: StockFacts,
  flows: readonly StockFlow[],
  days: readonly string[],
  mine: (named: NamedPart) => boolean = () => false,
): { day: string; stock: number; loose: number; own: number; lost: Batch[] }[] {
  const pool: Batch[] = [];
  const keep = (b: Batch): void => {
    const at = pool.findIndex((x) => x.expiry > b.expiry);
    pool.splice(at === -1 ? pool.length : at, 0, { ...b });
  };
  /** Goods without a last day; below zero is what is owed. */
  let plain = f.usable;
  for (const e of f.expiringParts) {
    keep(e);
    plain -= e.qty;
  }
  const takeLot = (x: StockFlow): number => {
    let open = -x.qty;
    if (x.lotId == null) return open;
    if (x.expiry == null) {
      const n = Math.min(open, Math.max(0, plain));
      plain -= n;
      return open - n;
    }
    for (const b of pool) {
      if (b.lotId !== x.lotId) continue;
      const n = Math.min(open, b.qty);
      b.qty -= n;
      open -= n;
    }
    return open;
  };
  const take = (qty: number): void => {
    let open = qty;
    while (open > 0 && pool.length > 0) {
      const b = pool[0] as Batch;
      const n = Math.min(open, b.qty);
      b.qty -= n;
      open -= n;
      if (b.qty <= 0) pool.shift();
    }
    plain -= open;
  };
  const kept = new Map<string, Batch[]>();
  const asking = new Set<string>();
  for (const a of f.namedParts) {
    // The whole share, always: a shelf that is short elsewhere is short for the others.
    plain -= a.expiry === null ? a.qty : takeLot({ day: f.today, qty: -a.qty, lotId: a.lotId, expiry: a.expiry });
    kept.set(a.soLineId, [...(kept.get(a.soLineId) ?? []), { expiry: a.expiry ?? '9999-12-31', lotId: a.lotId, number: a.number, qty: a.qty }]);
    if (mine(a)) asking.add(a.soLineId);
  }
  if (plain < 0) {
    const owed = -plain;
    plain = 0;
    take(owed);
  }
  const keptQty = (of: (line: string) => boolean): number => [...kept].reduce((n, [line, batches]) => n + (of(line) ? batches.reduce((m, b) => m + b.qty, 0) : 0), 0);
  /** What a line takes of the goods named for it; the rest is answered. */
  const takeKept = (x: StockFlow): number => {
    let open = -x.qty;
    for (const b of x.soLineId === undefined ? [] : (kept.get(x.soLineId) ?? [])) {
      const n = Math.min(open, b.qty);
      b.qty -= n;
      open -= n;
    }
    return open;
  };
  const byDay = new Map<string, StockFlow[]>();
  for (const x of flows) byDay.set(x.day, [...(byDay.get(x.day) ?? []), x]);
  return days.map((day) => {
    const lost: Batch[] = [];
    while (pool.length > 0 && (pool[0] as Batch).expiry < day) lost.push(pool.shift() as Batch);
    for (const [line, batches] of kept) {
      lost.push(...batches.filter((b) => b.expiry < day));
      kept.set(line, batches.filter((b) => b.expiry >= day));
    }
    const own = byDay.get(day) ?? [];
    const last = (x: StockFlow): string => x.expiry ?? '9999-12-31';
    const comes = own.filter((x) => x.qty > 0 && last(x) >= day).sort((a, b) => last(a).localeCompare(last(b)));
    for (const x of comes) {
      const pays = Math.min(x.qty, Math.max(0, -plain));
      plain += pays;
      const rest = x.qty - pays;
      if (rest <= 0) continue;
      if (x.expiry == null) plain += rest;
      else keep({ expiry: x.expiry, lotId: x.lotId ?? '', number: x.number ?? '', qty: rest });
    }
    for (const x of own) if (x.qty < 0) take(takeLot({ ...x, qty: -takeKept(x) }));
    const loose = plain + pool.reduce((n, b) => n + b.qty, 0);
    return { day, stock: loose + keptQty(() => true), loose, own: keptQty((line) => asking.has(line)), lost: lost.filter((b) => b.qty > 0) };
  });
}

/** The day one receipt in inspection counts from: the inspection starts today, or on the day the goods come when that is later. */
function inspectedOn(f: StockFacts, i: InspectionPart, inspectionDay: string | null): string | null {
  if (inspectionDay === null || !(i.receivedAt > f.today)) return inspectionDay;
  return addDays(i.receivedAt, Math.round((Date.parse(inspectionDay) - Date.parse(f.today)) / 86_400_000));
}

/**
 * Everything known that comes or goes, on its day. An order that is overdue is due today. Goods of a supplier that are
 * late or have no day, and goods waiting for a lot nobody may use, are listed as not counted, never guessed.
 */
export function stockEvents(f: StockFacts, opts: { inspectionDay: string | null; skipOrderId?: string }): { events: (StockEvent & StockFlow)[]; notCounted: NotCounted[] } {
  const events: (StockEvent & StockFlow)[] = [];
  const notCounted: NotCounted[] = [];
  for (const r of f.reservedParts) {
    if (r.salesOrderId === opts.skipOrderId) continue;
    events.push({ day: r.day < f.today ? f.today : r.day, qty: -r.qty, what: 'reserved', number: r.number, id: r.soLineId, soLineId: r.soLineId });
  }
  for (const a of f.onOrderParts) {
    if (a.day === null || a.day < f.today) notCounted.push({ what: 'arrival', poId: a.poId, number: a.number, qty: a.qty, day: a.day, reason: a.day === null ? 'no_day' : 'late' });
    else events.push({ day: a.day, qty: a.qty, what: 'arrival', number: a.number, id: a.poId });
  }
  for (const i of f.inspectionParts) {
    const day = inspectedOn(f, i, opts.inspectionDay);
    if (i.lotBlocked) notCounted.push({ what: 'inspection', poId: i.poId, number: i.number, qty: i.qty, day: null, reason: 'lot_blocked' });
    else if (day !== null && i.expiry !== null && i.expiry < day) notCounted.push({ what: 'inspection', poId: i.poId, number: i.number, qty: i.qty, day, reason: 'expired_by_then' });
    else if (day !== null) events.push({ day, qty: i.qty, what: 'inspection', number: i.number, id: i.grId, expiry: i.expiry, lotId: i.lotId });
  }
  for (const l of f.laterParts) events.push({ day: l.day, qty: l.qty, what: 'booked', number: l.number ?? '', id: l.lotId ?? '', expiry: l.expiry, lotId: l.lotId });
  return { events, notCounted };
}

/** Every day a flow falls on, today, and the day after each last day, ascending. */
function namedDays(f: StockFacts, flows: readonly StockFlow[]): string[] {
  const last = [...f.expiringParts, ...flows].flatMap((x) => (x.expiry == null ? [] : [addDays(x.expiry, 1)]));
  return [...new Set([f.today, ...flows.map((e) => e.day), ...last.filter((d) => d > f.today)])].sort();
}

/**
 * US-J01.21, THE rule for whoever asks what a line gets, the backlog and every promise alike: what is named for it is its
 * own, whoever else waits, and only what it needs beyond that comes out of what the others leave.
 */
const withOwn = (own: number, loose: number): number => (own > 0 ? own + Math.max(0, loose) : loose);

/**
 * The days ahead: today with what is due by now, then every day something is due, arrives or expires. What persons named
 * for a line is set aside from today on and leaves on the line's day (US-J01.21). An order left out (`skipOrderId`) is the
 * one that asks, so `free` counts what is named for it (`withOwn`); with `forLineId` that line alone asks, and what is
 * named for the other lines of the order stays theirs.
 */
export function stockTimeline(f: StockFacts, opts: { inspectionDay: string | null; skipOrderId?: string; alsoToday?: number; also?: readonly StockFlow[]; forLineId?: string }): { days: TimelineDay[]; notCounted: NotCounted[] } {
  const { events, notCounted } = stockEvents(f, opts);
  const names = namedDays(f, events);
  // Said in a conversation and in no order yet: it leaves today like an order, and stands in no list.
  const also = opts.alsoToday ?? 0;
  // `also`: what lines asked about together take, each on a day of this list (US-D03.38).
  const flows: StockFlow[] = [...events, ...(also > 0 ? [{ day: f.today, qty: -also }] : []), ...(opts.also ?? [])];
  const mine = (n: NamedPart): boolean => (opts.forLineId === undefined ? n.salesOrderId === opts.skipOrderId : n.soLineId === opts.forLineId);
  const ran = (all: readonly StockFlow[]): ReturnType<typeof runStock> => runStock(f, all, names, mine);
  const run = ran(flows);
  // Neither is an event of a day, so neither shows as a change of one.
  const asked = (day: string): number => (opts.also ?? []).reduce((sum, a) => (a.day === day ? sum + a.qty : sum), 0);
  let before = f.usable - also;
  const days: TimelineDay[] = run.map(({ day, stock, lost }) => {
    const own: StockEvent[] = events.filter((e) => e.day === day).map(({ day: d, qty, what, number, id }) => ({ day: d, qty, what, number, id }));
    for (const b of lost) own.push({ day, qty: -b.qty, what: 'expiry', number: b.number, id: b.lotId });
    const change = stock - before - asked(day);
    before = stock;
    return { day, change, stock, free: 0, events: own };
  });
  let lowest = Number.POSITIVE_INFINITY;
  for (let i = days.length - 1; i >= 0; i -= 1) {
    const d = days[i] as TimelineDay;
    lowest = Math.min(lowest, (run[i] as { loose: number }).loose);
    d.free = lowest;
  }
  // With goods that expire the smallest later stock says too little: what leaves today takes the goods that would be
  // lost anyway. So the most that can leave is searched, between that smallest stock and everything there.
  if (run.some((r) => r.lost.length > 0)) {
    for (const [i, d] of days.entries()) {
      if (d.free < 0) continue;
      let low = d.free;
      let high = Math.max(low, (run[i] as { loose: number }).loose);
      while (low < high) {
        const ask = Math.ceil((low + high) / 2);
        const fits = ran([...flows, { day: d.day, qty: -ask }]).every((r) => r.day < d.day || r.loose >= 0);
        if (fits) low = ask;
        else high = ask - 1;
      }
      d.free = low;
    }
  }
  for (const [i, d] of days.entries()) d.free = withOwn((run[i] as { own: number }).own, d.free);
  return { days: days.filter((d) => d.day === f.today || d.events.length > 0), notCounted };
}

/** Free on `day`: the entry of the last named day on or before it (a quiet day keeps the figure of the day before). */
export function freeOn(days: readonly TimelineDay[], day: string): number {
  let i = 0;
  while (i + 1 < days.length && (days[i + 1] as TimelineDay).day <= day) i += 1;
  return (days[i] as TimelineDay).free;
}

/** The first day from `from` on which `qty` is free to the end; null when no known arrival brings that much. */
export function firstDayWith(days: readonly TimelineDay[], qty: number, from: string): string | null {
  if (freeOn(days, from) >= qty) return from;
  return days.find((d) => d.day > from && d.free >= qty)?.day ?? null;
}

// --- the verbs --------------------------------------------------------------------------------------------------

interface Figure {
  key: string;
  kind: 'actual' | 'calculated';
  qty: number;
  parts: unknown[];
  /** Named when the caller may see the figure but not what it is made of. */
  withheld?: 'read_sales';
}

function dayAsked(on: unknown, today: string): string | { refusal: Result } {
  if (on === undefined || on === null || on === '') return today;
  if (typeof on !== 'string' || !isCalendarDay(on)) return { refusal: err('invalid_input', { field: 'on', reason: 'a day, YYYY-MM-DD' }) };
  return on;
}

/** The first day goods in inspection are counted from; null when none of them is counted. */
const countedFrom = (days: readonly TimelineDay[]): string | null => days.find((d) => d.events.some((e) => e.what === 'inspection'))?.day ?? null;

function salesVisible(ctx: WorkspaceContext): boolean {
  return ctx.capabilities.assert('read_sales').ok;
}

/** `null` while goods in inspection are never counted on (`stock.inspection_days` = -1). */
export function inspectionDayOf(ctx: WorkspaceContext, today: string): string | null {
  const days = getSetting<number>(ctx, INSPECTION_DAYS_SETTING);
  return days < 0 ? null : addDays(today, days);
}

/**
 * `item_stock`: every quantity of one item, now. With `on` (today or later) also what is free on that day; with `on` in
 * the past only the stock of that evening, because what was reserved or ordered then is not kept.
 */
export function itemStock(ctx: WorkspaceContext, input: { itemId?: unknown; on?: unknown } = {}): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const today = bookToday(ctx);
  const on = dayAsked(input.on, today);
  if (typeof on !== 'string') return on.refusal;
  const f = stockFacts(ctx, input.itemId, today);
  if ('refusal' in f) return f.refusal;
  const head = { itemId: f.item.id, itemName: f.item.name, sku: f.item.sku, unit: f.item.unit };
  if (on < today) {
    const past = shelf(ctx, f.item.id, on).places.map((p) => ({ locationId: p.locationId, name: p.name, warehouseId: p.warehouseId, qty: p.onHand }));
    return ok({ ...head, asOf: on, figures: [{ key: 'on_hand', kind: 'actual', qty: sum(past), parts: past.filter((p) => p.qty !== 0) }], onlyOnHand: 'past_day' });
  }
  const sales = salesVisible(ctx);
  const calculated = (key: string, qty: number, parts: unknown[]): Figure => ({ key, kind: 'calculated', qty, parts });
  const actual = (key: string, qty: number, parts: unknown[]): Figure => ({ key, kind: 'actual', qty, parts });
  const figures: Figure[] = [
    actual('on_hand', f.onHand, f.places.filter((p) => p.onHand !== 0 || p.blocked !== 0)),
    actual('blocked', f.blocked, f.blockedParts),
    calculated('usable', f.usable, [{ key: 'on_hand', qty: f.onHand }, { key: 'blocked', qty: -f.blocked }]),
    { ...calculated('reserved', f.reserved, sales ? f.reservedParts : []), ...(sales || f.reservedParts.length === 0 ? {} : { withheld: 'read_sales' as const }) },
    calculated('free', f.free, [{ key: 'usable', qty: f.usable }, { key: 'reserved', qty: -f.reserved }]),
    actual('on_order', f.onOrder, f.onOrderParts),
    actual('in_inspection', f.inInspection, f.inspectionParts),
  ];
  const inspectionDay = inspectionDayOf(ctx, today);
  const t = stockTimeline(f, { inspectionDay });
  const bare = stockTimeline(f, { inspectionDay: null });
  return ok({
    ...head,
    asOf: today,
    figures,
    // US-J01.19: absent for an item without lots and while orders reserve no lots.
    ...(f.reservedWithoutLot === null ? {} : { reservedWithoutLot: f.reservedWithoutLot }),
    draftOrders: f.draftParts,
    bookedAhead: f.laterParts,
    ...(input.on === undefined || input.on === null || input.on === ''
      ? {}
      : {
          freeOn: {
            on,
            qty: freeOn(t.days, on),
            withoutInspection: freeOn(bare.days, on),
            inspectionCountedFrom: countedFrom(t.days),
            days: sales ? t.days : t.days.map(({ events: _e, ...d }) => d),
            notCounted: t.notCounted,
          },
        }),
  });
}

/**
 * `item_can_promise`: «Can I promise 75 m for Friday?» The quantity may be in any unit of the item. The answer never
 * hides a condition: goods in inspection are counted from `stock.inspection_days` on, and what is free without them
 * stands beside it. What this customer already has reserved is named, because it is taken off already; `alsoPromisedQty` is
 * for a quantity said in the same conversation that is in no order yet.
 */
export function itemCanPromise(
  ctx: WorkspaceContext,
  input: { itemId?: unknown; quantityMilli?: unknown; unit?: unknown; on?: unknown; contactId?: unknown; exceptSalesOrderId?: unknown; alsoPromisedQty?: unknown } = {},
): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const today = bookToday(ctx);
  const on = dayAsked(input.on, today);
  if (typeof on !== 'string') return on.refusal;
  if (on < today) return err('invalid_input', { field: 'on', reason: 'today or later' });
  if (typeof input.quantityMilli !== 'number' || !Number.isInteger(input.quantityMilli) || input.quantityMilli <= 0) return err('invalid_qty', { quantityMilli: input.quantityMilli });
  const also = input.alsoPromisedQty ?? 0;
  if (typeof also !== 'number' || !Number.isInteger(also) || also < 0) return err('invalid_input', { field: 'alsoPromisedQty', reason: 'whole main units, 0 or more' });
  const f = stockFacts(ctx, input.itemId, today);
  if ('refusal' in f) return f.refusal;
  const unit = typeof input.unit === 'string' && input.unit.length > 0 ? input.unit : f.item.unit;
  const factor = unitFactor(ctx, f.item.id, unit, { at: on });
  if (factor === undefined) return err('unknown_unit', { itemId: f.item.id, unit });
  const milli = toStockMilli(input.quantityMilli, factor);
  if (milli === null || milli % 1000 !== 0) return err('unit_conversion_inexact', { quantityMilli: input.quantityMilli, unit, reason: 'the quantity is not a whole number of the main unit' });
  const qty = milli / 1000;
  const skipOrderId = typeof input.exceptSalesOrderId === 'string' && input.exceptSalesOrderId.length > 0 ? input.exceptSalesOrderId : undefined;
  const inspectionDay = inspectionDayOf(ctx, today);
  const t = stockTimeline(f, { inspectionDay, alsoToday: also, ...(skipOrderId === undefined ? {} : { skipOrderId }) });
  const bare = stockTimeline(f, { inspectionDay: null, alsoToday: also, ...(skipOrderId === undefined ? {} : { skipOrderId }) });
  const free = freeOn(t.days, on);
  const withoutInspection = freeOn(bare.days, on);
  const sales = salesVisible(ctx);
  const contactId = typeof input.contactId === 'string' && input.contactId.length > 0 ? input.contactId : null;
  const lines = contactId === null ? [] : f.reservedParts.filter((r) => r.contactId === contactId && r.salesOrderId !== skipOrderId);
  return ok({
    itemId: f.item.id,
    unit: f.item.unit,
    on,
    qty,
    asked: { quantityMilli: input.quantityMilli, unit },
    alsoPromisedQty: also,
    /** `if_inspected`: only when the goods in inspection are accepted by then. */
    answer: withoutInspection >= qty ? 'yes' : free >= qty ? 'if_inspected' : 'no',
    free,
    freeWithoutInspection: withoutInspection,
    inspectionCountedFrom: countedFrom(t.days),
    /** How much of it can go on the day asked, and the first day on which all of it is free. */
    partQty: Math.min(qty, Math.max(0, free)),
    firstDay: firstDayWith(t.days, qty, on),
    alreadyReserved: contactId === null ? null : { qty: sales ? sum(lines) : null, lines: sales ? lines : [], ...(sales ? {} : { withheld: 'read_sales' }) },
    days: sales ? t.days : t.days.map(({ events: _e, ...d }) => d),
    notCounted: t.notCounted,
  });
}

// --- more promised than free, at the confirmation ------------------------------------------------------------------

/** `off`: confirming says nothing. `warn` (default in a new book) names the items. `refuse` stops the confirmation. */
export const OVERSELL_SETTING = 'stock.oversell';

export interface MoreThanFree {
  itemId: string;
  itemName: string;
  /** Free before this order, and what this order takes: main units. */
  free: number;
  wanted: number;
}

/**
 * The items of which this order promises more than is free without it: a draft about to be confirmed, or a confirmed
 * order whose quantity rose. Movements booked for a later day that take goods away count as gone. Empty while the setting is off.
 */
export function moreThanFree(ctx: WorkspaceContext, salesOrderId: string, itemIds: readonly string[]): { mode: 'off' | 'warn' | 'refuse'; items: MoreThanFree[] } {
  const mode = getSetting<'off' | 'warn' | 'refuse'>(ctx, OVERSELL_SETTING);
  if (mode === 'off') return { mode, items: [] };
  const items: MoreThanFree[] = [];
  for (const itemId of new Set(itemIds)) {
    const f = stockFacts(ctx, itemId);
    if ('refusal' in f) continue;
    const ofOrder = (rows: readonly ReservedPart[]): number => sum(rows.filter((r) => r.salesOrderId === salesOrderId));
    const wanted = ofOrder(reservedLines(ctx, itemId, salesOrderId));
    const free = f.free + ofOrder(f.reservedParts) + sum(f.laterParts.filter((l) => l.qty < 0));
    if (wanted > free) items.push({ itemId, itemName: f.item.name, free, wanted });
  }
  return { mode, items };
}

// --- the shelf an order line is served from ---------------------------------------------------------------------

/**
 * What the shelf holds FOR one order line, in main units: everything on hand, or, with
 * `sales_orders.backorder_after_reserved` on, the usable stock less what the lines served before it take. So two orders
 * over the same last ten pieces do not both read «no backlog». US-J01.21: what persons named for a line counts for that
 * line alone, whatever its turn; an earlier line takes only what it needs beside its own named goods.
 */
export function onHandForLine(ctx: WorkspaceContext, line: { id: string; sales_order_id: string; item_id: string }): number {
  if (getSetting<boolean>(ctx, 'sales_orders.backorder_after_reserved') !== true) {
    return (
      ctx.store.db.prepare('SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement WHERE workspace_id = ? AND item_id = ?').get(ctx.workspaceId, line.item_id) as { n: number }
    ).n;
  }
  let left = shelf(ctx, line.item_id, bookToday(ctx)).places.reduce((n, p) => n + p.usable, 0);
  const lines = linesInTurn(ctx, line.item_id, line.sales_order_id);
  const named = new Map<string, number>();
  for (const s of lotSharing(ctx, line.item_id, { only: 'named', lines }).shares) {
    named.set(s.soLineId, (named.get(s.soLineId) ?? 0) + s.named);
    left -= s.named;
  }
  for (const r of lines) {
    if (r.soLineId === line.id) break;
    left -= r.qty - (named.get(r.soLineId) ?? 0);
  }
  return withOwn(named.get(line.id) ?? 0, Math.max(0, left));
}
