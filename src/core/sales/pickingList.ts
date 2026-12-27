/**
 * D03 US-D03.41 (row orders-pick): `sales_order_picking_list`, one list for several orders, place by place, so each aisle is
 * walked once.
 *
 * It takes the goods as a Lieferschein takes them (`deliveryTracking.ts`): what expires first leaves first, a lot on hold or
 * past its day and a serial number kept for somebody are never listed, and one lot covers whole units of the order line
 * only. The orders are served in the one order of `reservedLines`, the promised day first. What is not there is named beside
 * and never listed as if it were.
 *
 * A pure read: nothing is reserved, nothing is filed, no goods move. §H-TENANT on every query.
 */

import { lotDayReadableSql } from '../inventory/lotDay.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { openDropshipMilli } from '../purchase/poW3.js';
import { reservedLines } from '../stock/itemStock.js';
import { daysNeeded, shortDatedSoon, tooShort, type ShortDated } from './customerDaysLeft.js';
import { lotClaims } from '../stock/lotAsks.js';
import { takeForLine, type TrackedChoice } from './deliveryTracking.js';
import { stampedStockMilli } from './itemUnits.js';
import { customerLocale, swissDate, type OrderLocale } from './orderTexts.js';
import { orderHoldRefusal, readLines, readOrder } from './salesOrders.js';
import type { SalesOrderRow, SoLineRow } from './salesOrders.js';
import { buildTextPdf } from './textPdf.js';
import { unitWord } from './sheet/words.js';

/** `off` (default) or `on`. */
export const PICKING_LIST_SETTING = 'sales_orders.picking_list';

/** The most orders one list takes. */
const MOST_ORDERS = 100;

interface Pick {
  itemId: string;
  name: string;
  sku: string | null;
  unit: string | null;
  lotNumber: string | null;
  expiry: string | null;
  serialNumber: string | null;
  /** Whole main units. */
  qty: number;
  orders: { salesOrderId: string; soLineId: string; number: string; contactName: string | null; qty: number }[];
}
interface Place {
  locationId: string;
  name: string;
  items: Pick[];
}
interface Missing {
  itemId: string;
  name: string;
  salesOrderId: string;
  soLineId: string;
  number: string;
  qty: number;
  /** US-J01.22: goods of the lots named for the line; they lie outside the places the list covers. */
  reason?: 'reserved_lot_elsewhere';
  lotNumbers?: string[];
}
type LeftOut = { salesOrderId: string; number: string; reason: 'draft' | 'cancelled' | 'on_hold' | 'nothing_open' };

interface OnShelf extends TrackedChoice {
  locationId: string;
  place: string;
}

/** The places a list covers: all of them, one warehouse, or one place with what is inside it. */
function placesOf(ctx: WorkspaceContext, input: { warehouseId?: unknown; locationId?: unknown }): { sql: string; params: string[] } | { refusal: Result } {
  const named = (['warehouseId', 'locationId'] as const).filter((f) => input[f] !== undefined && input[f] !== null);
  if (named.length === 2) return { refusal: err('invalid_input', { field: 'locationId', reason: 'name a warehouse or a place, not both' }) };
  const field = named[0];
  if (field === undefined) return { sql: '', params: [] };
  const id = input[field];
  if (typeof id !== 'string' || id.length === 0) return { refusal: err('invalid_input', { field }) };
  if (field === 'warehouseId') {
    const known = ctx.store.db.prepare('SELECT id FROM warehouse WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id);
    return known === undefined ? { refusal: err('not_found', { warehouseId: id }) } : { sql: 'AND l.warehouse_id = ?', params: [id] };
  }
  const place = ctx.store.db.prepare('SELECT id, path FROM stock_location WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as { id: string; path: string | null } | undefined;
  if (place === undefined) return { refusal: err('not_found', { locationId: id }) };
  const inside = place.path ?? `/${place.id}/`;
  return { sql: 'AND (l.id = ? OR substr(l.path, 1, length(?)) = ?)', params: [place.id, inside, inside] };
}

/** What lies on the shelves of an item and may leave today, what expires first on top, then in the order of the places. */
function shelfOf(ctx: WorkspaceContext, itemId: string, day: string, places: { sql: string; params: string[] }): OnShelf[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.id AS locationId, l.name AS place, m.lot_id AS lotId, lot.number AS lotNumber, substr(lot.expiry_date, 1, 10) AS expiry,
              m.serial_id AS serialId, serial.number AS serialNumber, COALESCE(serial.status = 'reserved', 0) AS reserved, SUM(m.qty) AS qty
         FROM stock_movement m
         JOIN stock_location l ON l.workspace_id = m.workspace_id AND l.id = m.location_id
         LEFT JOIN lot ON lot.workspace_id = m.workspace_id AND lot.id = m.lot_id
         LEFT JOIN serial ON serial.workspace_id = m.workspace_id AND serial.id = m.serial_id
        WHERE m.workspace_id = ? AND m.item_id = ? AND substr(m.moved_at, 1, 10) <= ? ${places.sql}
          AND (lot.id IS NULL OR (lot.status NOT IN ('held', 'expired', 'closed', 'archived') AND (lot.expiry_date IS NULL OR (substr(lot.expiry_date, 1, 10) >= ? AND ${lotDayReadableSql('lot.expiry_date')}))))
          AND (serial.id IS NULL OR serial.status NOT IN ('scrapped', 'archived'))
        GROUP BY l.id, m.lot_id, m.serial_id
       HAVING SUM(m.qty) > 0
        ORDER BY lot.expiry_date IS NULL, substr(lot.expiry_date, 1, 10), l.warehouse_id, l.path, l.name, l.id, lot.number, serial.number`,
    )
    .all(ctx.workspaceId, itemId, day, ...places.params, day) as (Omit<OnShelf, 'reserved'> & { reserved: number })[];
  return rows.map((r) => ({ ...r, reserved: r.reserved === 1 }));
}

export function salesOrderPickingList(
  ctx: WorkspaceContext,
  input: { salesOrderIds?: unknown; warehouseId?: unknown; locationId?: unknown; format?: unknown } = {},
): Result {
  if (getSetting<string>(ctx, PICKING_LIST_SETTING) !== 'on') return err('setting_off', { setting: PICKING_LIST_SETTING });
  const ids = input.salesOrderIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MOST_ORDERS) return err('invalid_input', { field: 'salesOrderIds', min: 1, max: MOST_ORDERS });
  if (input.format !== undefined && input.format !== 'pdf') return err('invalid_input', { field: 'format', allowed: ['pdf'] });
  const orders = new Map<string, SalesOrderRow>();
  for (const [index, id] of ids.entries()) {
    const order = typeof id === 'string' ? readOrder(ctx, id) : undefined;
    if (order === undefined) return err('not_found', { position: index + 1, salesOrderId: id ?? null });
    orders.set(order.id, order);
  }
  const places = placesOf(ctx, input);
  if ('refusal' in places) return places.refusal;

  const day = bookToday(ctx);
  const leftOut: LeftOut[] = [];
  const served = new Set<string>();
  for (const o of orders.values()) {
    if (o.status === 'draft' || o.status === 'cancelled') leftOut.push({ salesOrderId: o.id, number: o.number, reason: o.status });
    else if (orderHoldRefusal(ctx, o) !== null) leftOut.push({ salesOrderId: o.id, number: o.number, reason: 'on_hold' });
    else served.add(o.id);
  }

  const itemOf = ctx.store.db.prepare('SELECT name, item_sku AS sku, unit, track_stock AS tracked FROM item WHERE workspace_id = ? AND id = ?');
  const lineOf = new Map<string, SoLineRow>([...served].flatMap((id) => readLines(ctx, id).map((l) => [l.id, l] as [string, SoLineRow])));
  // A sent direct delivery goes from the supplier to the customer: nobody picks it here.
  const direct = openDropshipMilli(ctx, undefined, true);
  const shelves = new Map<string, OnShelf[]>();
  const byPlace = new Map<string, Place>();
  const missing: Missing[] = [];
  const warnings: ShortDated[] = [];
  const listed = new Set<string>();
  const claims = lotClaims(ctx, null);
  const neededOf = new Map([...served].map((id) => [id, daysNeeded(ctx, (orders.get(id) as SalesOrderRow).contact_id)]));

  for (const r of reservedLines(ctx, null).filter((l) => served.has(l.salesOrderId))) {
    const item = itemOf.get(ctx.workspaceId, r.itemId) as { name: string; sku: string | null; unit: string | null; tracked: number } | undefined;
    const line = lineOf.get(r.soLineId);
    if (item === undefined || line === undefined || item.tracked !== 1) continue;
    listed.add(r.salesOrderId);
    let shelf = shelves.get(r.itemId);
    if (shelf === undefined) shelves.set(r.itemId, (shelf = shelfOf(ctx, r.itemId, day, places)));
    // US-D03.55: what is not good for long enough at this customer may still go to the next.
    const needed = neededOf.get(r.salesOrderId)?.(r.itemId) ?? 0;
    const { taken, open, elsewhere } = takeForLine(line, line.qty - line.delivered_qty - (direct.get(line.id) ?? 0), shelf, claims, { leave: (c) => c.reserved || tooShort(c.expiry, day, needed) });
    for (const { choice, qty } of taken) {
      const units = (stampedStockMilli(line, qty) as number) / 1000;
      choice.qty -= units;
      let place = byPlace.get(choice.locationId);
      if (place === undefined) byPlace.set(choice.locationId, (place = { locationId: choice.locationId, name: choice.place, items: [] }));
      let pick = place.items.find((p) => p.itemId === r.itemId && p.lotNumber === choice.lotNumber && p.serialNumber === choice.serialNumber);
      if (pick === undefined) {
        const { tracked: _t, ...words } = item;
        place.items.push((pick = { itemId: r.itemId, ...words, lotNumber: choice.lotNumber, expiry: choice.expiry, serialNumber: choice.serialNumber, qty: 0, orders: [] }));
      }
      pick.qty += units;
      pick.orders.push({ salesOrderId: r.salesOrderId, soLineId: r.soLineId, number: r.number, contactName: r.contactName, qty: units });
    }
    // US-J01.22: a lot named for the line is listed even when it is too short-dated for the customer, and that is said.
    warnings.push(...(shortDatedSoon(ctx, r.contactId, day, taken.map((t) => ({ soLineId: r.soLineId, itemId: r.itemId, lotId: t.choice.lotId }))).warnings ?? []));
    const who = { itemId: r.itemId, name: item.name, salesOrderId: r.salesOrderId, soLineId: r.soLineId, number: r.number };
    const away = elsewhere.reduce((n, e) => n + e.qty, 0);
    if (away > 0) missing.push({ ...who, qty: away, reason: 'reserved_lot_elsewhere', lotNumbers: elsewhere.map((e) => e.lotNumber) });
    const lacking = Math.ceil((stampedStockMilli(line, open) ?? open) / 1000) - away;
    if (lacking > 0) missing.push({ ...who, qty: lacking });
  }
  for (const id of served) if (!listed.has(id)) leftOut.push({ salesOrderId: id, number: (orders.get(id) as SalesOrderRow).number, reason: 'nothing_open' });

  const order = placeOrder(ctx, [...byPlace.keys()]);
  const list = [...byPlace.values()].sort((a, b) => order.indexOf(a.locationId) - order.indexOf(b.locationId));
  for (const p of list) p.items.sort((a, b) => a.name.localeCompare(b.name, 'de-CH') || (a.lotNumber ?? '').localeCompare(b.lotNumber ?? '') || (a.serialNumber ?? '').localeCompare(b.serialNumber ?? ''));
  const answer = { day, places: list, missing, leftOut, ...(warnings.length === 0 ? {} : { warnings }) };
  if (input.format !== 'pdf') return ok(answer);
  const content = Buffer.from(buildTextPdf(paperLines(customerLocale(ctx, null, 'delivery_note'), day, [...orders.values()].map((o) => o.number), list, missing, leftOut), { size: 11, left: 50, top: 790, leading: 18 }), 'latin1');
  return ok({ ...answer, preview: { base64: content.toString('base64'), mime: 'application/pdf' } });
}

/** The places in the order they are walked: by warehouse, then by the way through it. */
function placeOrder(ctx: WorkspaceContext, ids: readonly string[]): string[] {
  if (ids.length === 0) return [];
  return (
    ctx.store.db
      .prepare(
        `SELECT l.id FROM stock_location l LEFT JOIN warehouse w ON w.workspace_id = l.workspace_id AND w.id = l.warehouse_id
          WHERE l.workspace_id = ? AND l.id IN (${ids.map(() => '?').join(', ')}) ORDER BY w.is_default DESC, w.code, COALESCE(l.code, l.name), l.name, l.id`,
      )
      .all(ctx.workspaceId, ...ids) as { id: string }[]
  ).map((r) => r.id);
}

interface PaperWords {
  title: string;
  orders: string;
  lot: string;
  serial: string;
  missing: string;
  leftOut: string;
  reason: Record<LeftOut['reason'], string>;
}
const WORDS: Record<OrderLocale, PaperWords> = {
  'de-CH': { title: 'Rüstliste', orders: 'Aufträge', lot: 'Charge', serial: 'Seriennummer', missing: 'Es fehlt', leftOut: 'Nicht dabei', reason: { draft: 'noch nicht bestätigt', cancelled: 'storniert', on_hold: 'angehalten', nothing_open: 'nichts offen' } },
  'fr-CH': { title: 'Liste de préparation', orders: 'Commandes', lot: 'Lot', serial: 'Numéro de série', missing: 'Manque', leftOut: 'Non compris', reason: { draft: 'pas encore confirmée', cancelled: 'annulée', on_hold: 'en attente', nothing_open: 'rien d\'ouvert' } },
  'it-CH': { title: 'Lista di prelievo', orders: 'Ordini', lot: 'Lotto', serial: 'Numero di serie', missing: 'Manca', leftOut: 'Non inclusi', reason: { draft: 'non ancora confermato', cancelled: 'annullato', on_hold: 'sospeso', nothing_open: 'niente di aperto' } },
  en: { title: 'Picking list', orders: 'Orders', lot: 'Lot', serial: 'Serial number', missing: 'Missing', leftOut: 'Left out', reason: { draft: 'not confirmed yet', cancelled: 'cancelled', on_hold: 'on hold', nothing_open: 'nothing open' } },
};

/** The characters one line of this paper holds at its size. */
const LINE = 92;
/** A text on as many lines as it needs, the rest indented. */
function wrapped(text: string, indent: string): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > LINE) {
    const at = rest.lastIndexOf(' ', LINE);
    const cut = at > indent.length + 20 ? at : LINE;
    out.push(rest.slice(0, cut));
    rest = `${indent}  ${rest.slice(cut).trimStart()}`;
  }
  return [...out, rest];
}

function paperLines(locale: OrderLocale, day: string, numbers: readonly string[], places: readonly Place[], missing: readonly Missing[], leftOut: readonly LeftOut[]): string[] {
  const w = WORDS[locale];
  const lines = [`${w.title} ${swissDate(day)}`, ...wrapped(`${w.orders}: ${numbers.join(', ')}`, '')];
  for (const p of places) {
    lines.push('', ...wrapped(p.name, ''));
    for (const i of p.items) {
      const count = [String(i.qty), unitWord(i.unit, i.qty * 1000, locale)].filter((x) => x.length > 0).join(' ');
      const tracked = [i.lotNumber === null ? '' : `${w.lot} ${i.lotNumber}`, i.serialNumber === null ? '' : `${w.serial} ${i.serialNumber}`].filter((x) => x.length > 0);
      lines.push(...wrapped(['[  ]', count, i.name, ...(i.sku === null ? [] : [`(${i.sku})`]), ...tracked].join('  '), '      '));
      for (const o of i.orders) lines.push(...wrapped(`          ${o.qty}  ${[o.number, o.contactName].filter((x) => x !== null).join(', ')}`, '          '));
    }
  }
  if (missing.length > 0) lines.push('', w.missing, ...missing.flatMap((m) => wrapped(`      ${m.qty}  ${m.name}, ${m.number}`, '      ')));
  if (leftOut.length > 0) lines.push('', w.leftOut, ...leftOut.map((o) => `      ${o.number}: ${w.reason[o.reason]}`));
  return lines;
}
