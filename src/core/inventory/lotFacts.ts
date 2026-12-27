/**
 * US-J01.16, US-J01.17: what a lot's record shows and nobody stores: where its goods lie, what of them is free, the goods
 * receipts that brought it, its supplier while it names none of its own, and the days that are left. Pure reads, every
 * query names the workspace (§H-TENANT). A lot's day is read through `lotDay` alone, never as raw text.
 */
import type { WorkspaceContext } from '../context.js';
import { resolveContactRef } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { lotSharing, lotState } from '../stock/itemStock.js';
import { bookToday } from '../time/day.js';
import { lotDay } from './lotDay.js';
import { daysBetween } from './lotItemDays.js';

export const EXPIRY_WARNING_SETTING = 'stock.expiry_warning_days';

/** The columns of a lot these reads look at. */
export interface LotFactsRow {
  id: string;
  item_id: string;
  status: string;
  expiry_date: string | null;
  manufactured_date: string | null;
  retest_date: string | null;
  supplier_contact_id: string | null;
}

export interface LotPlace {
  locationId: string;
  name: string;
  qty: number;
}

export interface LotReceipt {
  receiptId: string;
  number: string;
  day: string;
  qty: number;
  purchaseOrderId: string;
  purchaseOrderNumber: string | null;
  supplierContactId: string;
  supplierName: string | null;
}

export interface LotOrder {
  salesOrderId: string;
  number: string;
  soLineId: string;
  contactName: string | null;
  /** The day the goods are due. */
  day: string;
  qty: number;
  from: 'named' | 'planned';
}

export interface LotFacts {
  itemName: string;
  unit: string | null;
  onHand: number;
  places: LotPlace[];
  /** Why none of the goods are free (`lotState`, the rule `item_stock` and an issue go by); null when they are. */
  blocked: 'held' | 'expired' | 'archived' | 'day_unreadable' | null;
  notFree: number;
  /** US-J01.19: what orders take from this lot, named by a person or planned; 0 while orders reserve no lots. */
  reserved: number;
  /** `onHand` less `notFree` less `reserved`. */
  available: number;
  /** The orders behind `reserved`, in the order they are served; a line stands twice when it is named and planned. */
  reservedOrders: LotOrder[];
  orderCount: number;
  daysLeft: number | null;
  lifeShare: number | null;
  nearExpiry: boolean;
  retestDaysLeft: number | null;
  lastReceiptDay: string | null;
  supplier: { contactId: string; name: string | null; from: 'lot' | 'receipt' } | null;
}

const marks = (n: number): string => Array.from({ length: n }, () => '?').join(', ');

/** The facts of many lots at once: a handful of grouped reads for a page of a list, never one read per lot. */
export function lotFactsOf(ctx: WorkspaceContext, rows: readonly LotFactsRow[]): Map<string, LotFacts> {
  const out = new Map<string, LotFacts>();
  if (rows.length === 0) return out;
  const today = bookToday(ctx);
  const warnDays = getSetting<number>(ctx, EXPIRY_WARNING_SETTING);
  const items = new Map<string, { name: string; unit: string | null }>();
  const places = new Map<string, LotPlace[]>();
  const lastIn = new Map<string, string>();
  const firstSupplier = new Map<string, string>();
  for (let i = 0; i < rows.length; i += 400) {
    const part = rows.slice(i, i + 400);
    const ids = part.map((r) => r.id);
    const itemIds = [...new Set(part.map((r) => r.item_id))];
    for (const r of ctx.store.db.prepare(`SELECT id, name, unit FROM item WHERE workspace_id = ? AND id IN (${marks(itemIds.length)})`).all(ctx.workspaceId, ...itemIds) as { id: string; name: string; unit: string | null }[]) {
      items.set(r.id, { name: r.name, unit: r.unit });
    }
    const lying = ctx.store.db
      .prepare(
        `SELECT m.lot_id AS lotId, m.location_id AS locationId, l.name AS name, SUM(m.qty) AS qty
           FROM stock_movement m JOIN stock_location l ON l.workspace_id = m.workspace_id AND l.id = m.location_id
          WHERE m.workspace_id = ? AND m.lot_id IN (${marks(ids.length)})
          GROUP BY m.lot_id, m.location_id ORDER BY l.name, l.id`,
      )
      .all(ctx.workspaceId, ...ids) as (LotPlace & { lotId: string })[];
    for (const { lotId, ...p } of lying) places.set(lotId, [...(places.get(lotId) ?? []), p]);
    const came = ctx.store.db
      .prepare(
        `SELECT lot_id AS lotId, substr(MAX(moved_at), 1, 10) AS day FROM stock_movement
          WHERE workspace_id = ? AND movement_type = 'receipt' AND qty > 0 AND lot_id IN (${marks(ids.length)}) GROUP BY lot_id`,
      )
      .all(ctx.workspaceId, ...ids) as { lotId: string; day: string }[];
    for (const r of came) lastIn.set(r.lotId, r.day);
    const from = ctx.store.db
      .prepare(
        `SELECT gl.lot_id AS lotId, g.supplier_contact_id AS contactId
           FROM goods_receipt_doc_line gl JOIN goods_receipt_doc g ON g.workspace_id = gl.workspace_id AND g.id = gl.gr_id
          WHERE gl.workspace_id = ? AND g.status = 'posted' AND gl.lot_id IN (${marks(ids.length)})
          ORDER BY g.received_at, g.number, gl.line_no`,
      )
      .all(ctx.workspaceId, ...ids) as { lotId: string; contactId: string }[];
    for (const r of from) if (!firstSupplier.has(r.lotId)) firstSupplier.set(r.lotId, r.contactId);
  }
  // A supplier merged away is read as its survivor: a posted receipt keeps the id it was written with (US-C00.8).
  const parties = new Map<string, { id: string; name: string | null }>();
  const partyOf = (id: string): { id: string; name: string | null } => {
    let party = parties.get(id);
    if (party === undefined) {
      const ref = resolveContactRef(ctx, id);
      party = { id: ref?.id ?? id, name: ref?.name ?? null };
      parties.set(id, party);
    }
    return party;
  };
  // One read of the shares for the whole page: of the one item it shows, else of the book.
  const itemsShown = [...new Set(rows.map((r) => r.item_id))];
  const sharing = lotSharing(ctx, itemsShown.length === 1 ? (itemsShown[0] as string) : null, { today });
  const lineOf = new Map(sharing.lines.map((l, turn) => [l.soLineId, { ...l, turn }]));
  const ordersOf = new Map<string, (LotOrder & { turn: number })[]>();
  for (const s of sharing.shares) {
    const l = lineOf.get(s.soLineId);
    if (l === undefined) continue;
    const of = ordersOf.get(s.lotId) ?? [];
    ordersOf.set(s.lotId, of);
    for (const from of ['named', 'planned'] as const) {
      if (s[from] > 0) of.push({ salesOrderId: l.salesOrderId, number: l.number, soLineId: l.soLineId, contactName: l.contactName, day: l.day, qty: s[from], from, turn: l.turn });
    }
  }
  for (const r of rows) {
    const orders = (ordersOf.get(r.id) ?? []).sort((a, b) => a.turn - b.turn).map(({ turn: _turn, ...o }) => o);
    const reserved = orders.reduce((sum, o) => sum + o.qty, 0);
    const lies = places.get(r.id) ?? [];
    const onHand = lies.reduce((sum, p) => sum + p.qty, 0);
    const last = lotDay(r.expiry_date);
    const made = lotDay(r.manufactured_date);
    const retest = lotDay(r.retest_date);
    const blocked = lotState(r.status, r.expiry_date === null ? null : r.expiry_date.slice(0, 10), today);
    const daysLeft = last.day === null ? null : daysBetween(today, last.day);
    const life = last.day !== null && made.day !== null ? daysBetween(made.day, last.day) : null;
    const supplierId = r.supplier_contact_id ?? firstSupplier.get(r.id);
    out.set(r.id, {
      itemName: items.get(r.item_id)?.name ?? '',
      unit: items.get(r.item_id)?.unit ?? null,
      onHand,
      places: lies.filter((p) => p.qty !== 0),
      blocked,
      notFree: blocked === null ? 0 : onHand,
      reserved,
      available: blocked === null ? onHand - reserved : 0,
      reservedOrders: orders,
      orderCount: new Set(orders.map((o) => o.salesOrderId)).size,
      daysLeft,
      lifeShare: life === null || life <= 0 || daysLeft === null ? null : Math.min(1, Math.max(0, daysLeft / life)),
      nearExpiry: daysLeft !== null && daysLeft <= warnDays && onHand > 0,
      retestDaysLeft: retest.day === null ? null : daysBetween(today, retest.day),
      lastReceiptDay: lastIn.get(r.id) ?? null,
      supplier: supplierId === undefined ? null : { contactId: partyOf(supplierId).id, name: partyOf(supplierId).name, from: r.supplier_contact_id !== null ? 'lot' : 'receipt' },
    });
  }
  return out;
}

/**
 * Every posted goods receipt that names the lot, oldest first. The receipt keeps the supplier id it was written with
 * (US-C00.8); a reader gets the party that id is today: a supplier merged away is named as its survivor, by id and name,
 * through `resolveContactRef` as every other reader of a contact does.
 */
export function lotReceipts(ctx: WorkspaceContext, lotId: string): LotReceipt[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT g.id AS receiptId, g.number AS number, substr(g.received_at, 1, 10) AS day, SUM(gl.qty) AS qty,
              g.po_id AS purchaseOrderId, po.number AS purchaseOrderNumber, g.supplier_contact_id AS supplierContactId
         FROM goods_receipt_doc_line gl
         JOIN goods_receipt_doc g ON g.workspace_id = gl.workspace_id AND g.id = gl.gr_id
         LEFT JOIN purchase_order po ON po.workspace_id = g.workspace_id AND po.id = g.po_id
        WHERE gl.workspace_id = ? AND gl.lot_id = ? AND g.status = 'posted'
        GROUP BY g.id ORDER BY g.received_at, g.number`,
    )
    .all(ctx.workspaceId, lotId) as Omit<LotReceipt, 'supplierName'>[];
  return rows.map((row) => {
    const party = resolveContactRef(ctx, row.supplierContactId);
    return { ...row, supplierContactId: party?.id ?? row.supplierContactId, supplierName: party?.name ?? null };
  });
}
