/**
 * What the tab «Lager» of the item page knows: the answer of `item_stock`, read into types, and the few groupings the page
 * needs (places into warehouses, lots into places). The figures are the engine's: nothing here works out a stock figure of
 * its own, except the one sum «Wareneingang» (ordered plus in inspection) the approved page shows as one door.
 */
export const DOORS = ['on_hand', 'blocked', 'reserved', 'free', 'inbound', 'moves'] as const;
/** What stands open under the stock line. */
export type LagerDoor = (typeof DOORS)[number];
export const isDoor = (v: unknown): v is LagerDoor => typeof v === 'string' && (DOORS as readonly string[]).includes(v);

export interface PlacePart {
  locationId: string;
  name: string;
  warehouseId: string | null;
  onHand: number;
  blocked: number;
  usable: number;
}
/** `archived`: the lot or the piece was taken out of use while goods of it were still here. */
export type BlockReason = 'held' | 'expired' | 'scrapped' | 'archived' | 'day_unreadable';
export interface BlockedPart {
  lotId: string | null;
  serialId: string | null;
  number: string;
  reason: BlockReason;
  locationId: string;
  qty: number;
}
export interface ReservedPart {
  salesOrderId: string;
  number: string;
  soLineId: string;
  contactId: string | null;
  contactName: string | null;
  qty: number;
  day: string;
  dayFrom: 'line' | 'order_expected' | 'order_supply' | 'order_date';
}
export interface OnOrderPart {
  poId: string;
  number: string;
  supplierContactId: string;
  supplierName: string | null;
  qty: number;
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
  lotBlocked: boolean;
}
export type EventKind = 'reserved' | 'arrival' | 'inspection' | 'expiry' | 'booked';
export interface StockDay {
  day: string;
  change: number;
  stock: number;
  free: number;
  /** Absent when the person may not see the orders. */
  events: { qty: number; what: EventKind; number: string; id: string }[] | null;
}
export interface NotCounted {
  what: 'arrival' | 'inspection';
  number: string;
  qty: number;
  day: string | null;
  reason: 'late' | 'no_day' | 'lot_blocked' | 'expired_by_then';
}
export interface ItemStock {
  itemId: string;
  itemName: string;
  unit: string;
  asOf: string;
  onHand: number;
  blocked: number;
  usable: number;
  reserved: number;
  free: number;
  onOrder: number;
  inInspection: number;
  places: PlacePart[];
  blockedParts: BlockedPart[];
  reservedParts: ReservedPart[];
  /** The person sees the figure and not the orders behind it. */
  reservedWithheld: boolean;
  onOrderParts: OnOrderPart[];
  inspectionParts: InspectionPart[];
  days: StockDay[];
  notCounted: NotCounted[];
}

const list = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const num = (v: unknown): number => (typeof v === 'number' ? v : 0);

/** Two lines of one receipt with the same lot at the same place are one heap of goods, checked together. */
function oneRowPerLot(parts: readonly InspectionPart[]): InspectionPart[] {
  const out: InspectionPart[] = [];
  for (const p of parts) {
    const same = out.find((x) => x.grId === p.grId && x.lotId === p.lotId && x.locationId === p.locationId);
    if (same === undefined) out.push({ ...p });
    else same.qty += p.qty;
  }
  return out;
}

export function readItemStock(body: Record<string, unknown>): ItemStock {
  const figures = new Map(list<{ key: string; qty: number; parts: unknown[]; withheld?: string }>(body.figures).map((f) => [f.key, f]));
  const qty = (key: string): number => num(figures.get(key)?.qty);
  const parts = <T,>(key: string): T[] => list<T>(figures.get(key)?.parts);
  const freeOn = (body.freeOn ?? {}) as { days?: unknown; notCounted?: unknown };
  return {
    itemId: String(body.itemId ?? ''),
    itemName: String(body.itemName ?? ''),
    unit: typeof body.unit === 'string' ? body.unit : '',
    asOf: String(body.asOf ?? ''),
    onHand: qty('on_hand'),
    blocked: qty('blocked'),
    usable: qty('usable'),
    reserved: qty('reserved'),
    free: qty('free'),
    onOrder: qty('on_order'),
    inInspection: qty('in_inspection'),
    places: parts<PlacePart>('on_hand'),
    blockedParts: parts<BlockedPart>('blocked'),
    reservedParts: parts<ReservedPart>('reserved'),
    reservedWithheld: figures.get('reserved')?.withheld !== undefined,
    onOrderParts: parts<OnOrderPart>('on_order'),
    inspectionParts: oneRowPerLot(parts<InspectionPart>('in_inspection')),
    days: list<StockDay>(freeOn.days).map((d) => ({ ...d, events: Array.isArray(d.events) ? d.events : null })),
    notCounted: list<NotCounted>(freeOn.notCounted),
  };
}

export interface Warehouse {
  id: string;
  name: string;
}
export interface Location {
  id: string;
  name: string;
  warehouseId: string | null;
  active: boolean;
}
export interface LotRow {
  lotId: string;
  lotNumber: string;
  locationId: string;
  expiryDate: string | null;
  status: string;
  qty: number;
}
export interface SerialRow {
  id: string;
  number: string;
  locationId: string | null;
  status: string;
  lotId: string | null;
}
/** A lot of the item, also one that lies nowhere any more. */
export interface Lot {
  id: string;
  number: string;
  expiry: string | null;
}
/** A movement booked for a day still to come: the lot reads count it already, the stock figure does not. */
export interface AheadMove {
  locationId: string;
  lotId: string | null;
  serialId: string | null;
  qty: number;
}

/** The lots as they lie today: what is booked for a later day is taken off again, so they add up to the stock of their place. */
export function lotsToday(lots: readonly LotRow[], ahead: readonly AheadMove[]): LotRow[] {
  if (ahead.length === 0) return lots.filter((l) => l.qty !== 0);
  return lots.map((l) => ({ ...l, qty: l.qty - ahead.reduce((n, m) => (m.serialId === null && m.lotId === l.lotId && m.locationId === l.locationId ? n + m.qty : n), 0) })).filter((l) => l.qty !== 0);
}
/** The same for a piece: where it lies today, or nowhere. */
export function serialsToday(serials: readonly SerialRow[], ahead: readonly AheadMove[]): SerialRow[] {
  return serials.map((s) => {
    const own = ahead.filter((m) => m.serialId === s.id);
    if (own.length === 0) return s;
    const at = new Map<string, number>(s.locationId === null ? [] : [[s.locationId, 1]]);
    for (const m of own) at.set(m.locationId, (at.get(m.locationId) ?? 0) - m.qty);
    return { ...s, locationId: [...at].find(([, n]) => n > 0)?.[0] ?? null };
  });
}

/** One place of the item's goods: a warehouse, or a location that belongs to none. */
export interface Site {
  id: string;
  name: string;
  onHand: number;
  blocked: number;
  usable: number;
  inspection: number;
}

/** The warehouses that hold the item or have goods of it in inspection, in the company's order. */
export function sitesOf(stock: ItemStock, warehouses: readonly Warehouse[], locations: readonly Location[]): Site[] {
  const sites = new Map<string, Site>();
  const siteOf = (warehouseId: string | null, locationId: string, locationName: string): Site => {
    const id = warehouseId ?? locationId;
    let site = sites.get(id);
    if (site === undefined) {
      site = { id, name: warehouses.find((w) => w.id === warehouseId)?.name ?? locationName, onHand: 0, blocked: 0, usable: 0, inspection: 0 };
      sites.set(id, site);
    }
    return site;
  };
  for (const p of stock.places) {
    const site = siteOf(p.warehouseId, p.locationId, p.name);
    site.onHand += p.onHand;
    site.blocked += p.blocked;
    site.usable += p.usable;
  }
  for (const i of stock.inspectionParts) {
    const at = locations.find((l) => l.id === i.locationId);
    if (at !== undefined) siteOf(at.warehouseId, at.id, at.name).inspection += i.qty;
  }
  const rank = (s: Site): number => {
    const at = warehouses.findIndex((w) => w.id === s.id);
    return at === -1 ? warehouses.length : at;
  };
  return [...sites.values()].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, 'de-CH'));
}

export type BinState = 'free' | BlockReason | 'inspection';
/** What lies at one location: a lot, a piece with its serial number, or goods without either. */
export interface Bin {
  key: string;
  siteId: string;
  locationId: string;
  location: string;
  lotId: string | null;
  /** The lot a piece belongs to has a number of its own. */
  lotNumber: string | null;
  serialId: string | null;
  /** The number of the lot or of the piece. */
  number: string | null;
  qty: number;
  state: BinState;
  expiry: string | null;
  /** Only in inspection: the receipt the goods came with. */
  receipt?: { id: string; number: string; day: string };
}

/** Goods in inspection: one row per receipt, lot and location. */
export const inspectionKey = (locationId: string, receiptId: string, lotId: string | null): string => `${locationId}:i:${receiptId}:${lotId ?? ''}`;

/** Every lot, piece and loose quantity by location; goods in inspection stand at theirs and count in no stock figure. */
export function binsOf(stock: ItemStock, lots: readonly LotRow[], serials: readonly SerialRow[], locations: readonly Location[], known: readonly Lot[] = []): Bin[] {
  const out: Bin[] = [];
  const reasonOf = (locationId: string, lotId: string | null, serialId: string | null): BinState =>
    (stock.blockedParts.find((b) => b.locationId === locationId && b.serialId !== null && b.serialId === serialId) ?? stock.blockedParts.find((b) => b.locationId === locationId && b.serialId === null && b.lotId !== null && b.lotId === lotId))?.reason ?? 'free';
  for (const p of stock.places) {
    const siteId = p.warehouseId ?? p.locationId;
    const base = { siteId, locationId: p.locationId, location: p.name };
    let rest = p.onHand;
    const pieces = serials.filter((s) => s.locationId === p.locationId);
    if (pieces.length > 0) {
      for (const s of pieces) {
        const lot = known.find((l) => l.id === s.lotId);
        out.push({ ...base, key: `${p.locationId}:s:${s.id}`, lotId: s.lotId, lotNumber: lot?.number ?? null, serialId: s.id, number: s.number, qty: 1, state: reasonOf(p.locationId, s.lotId, s.id), expiry: lot?.expiry ?? null });
      }
      rest -= pieces.length;
    } else {
      for (const l of lots.filter((x) => x.locationId === p.locationId)) {
        out.push({ ...base, key: `${p.locationId}:l:${l.lotId}`, lotId: l.lotId, lotNumber: l.lotNumber, serialId: null, number: l.lotNumber, qty: l.qty, state: reasonOf(p.locationId, l.lotId, null), expiry: l.expiryDate });
        rest -= l.qty;
      }
    }
    if (rest !== 0) out.push({ ...base, key: `${p.locationId}:-`, lotId: null, lotNumber: null, serialId: null, number: null, qty: rest, state: 'free', expiry: null });
  }
  for (const i of stock.inspectionParts) {
    const at = locations.find((l) => l.id === i.locationId);
    if (at === undefined) continue;
    out.push({
      key: inspectionKey(at.id, i.grId, i.lotId),
      siteId: at.warehouseId ?? at.id,
      locationId: at.id,
      location: at.name,
      lotId: i.lotId,
      lotNumber: i.lotNumber,
      serialId: null,
      number: i.lotNumber,
      qty: i.qty,
      state: 'inspection',
      expiry: i.expiry,
      receipt: { id: i.grId, number: i.number, day: i.receivedAt.slice(0, 10) },
    });
  }
  return out;
}

/** A day with the sum the approved page shows: what is usable that evening, less what is still promised for later. */
export interface FreeDay extends StockDay {
  key: string;
  /** The first row: now, before anything that still happens today. */
  now: boolean;
  stillReserved: number;
  left: number;
}

/**
 * «Frei» is one sum everywhere (the owner's answer of round 4): usable on that evening less what is still reserved. The
 * first row is now, so it says the same as the line; what still happens today has a row of its own below it. `free` of the engine answers another question (how much more can be promised for that
 * day, orders that later goods cover left aside), so it may be higher; it is not drawn beside this one. Empty when the
 * person may not see the orders.
 */
export function freeDays(stock: ItemStock): FreeDay[] {
  if (stock.days.some((d) => d.events === null)) return [];
  let stillReserved = 0;
  const out: FreeDay[] = [];
  for (const d of [...stock.days].reverse()) {
    out.unshift({ ...d, key: d.day, now: false, stillReserved, left: d.stock - stillReserved });
    for (const e of d.events ?? []) if (e.what === 'reserved') stillReserved -= e.qty;
  }
  const first = out[0];
  if (first === undefined) return out;
  if (first.events?.length === 0) return [{ ...first, now: true }, ...out.slice(1)];
  const before = first.stock - (first.events ?? []).reduce((n, e) => n + e.qty, 0);
  return [{ key: 'now', now: true, day: first.day, change: 0, stock: before, free: before, events: [], stillReserved, left: before - stillReserved }, ...out];
}

/** The first day goods come, with what is free from then on: what stands under «Frei». */
export function nextGoods(stock: ItemStock): { what: 'inspection' | 'arrival'; day: string; free: number } | null {
  for (const d of freeDays(stock)) {
    const what = d.events?.some((e) => e.what === 'inspection') === true ? 'inspection' : d.events?.some((e) => e.what === 'arrival') === true ? 'arrival' : null;
    if (what !== null) return { what, day: d.day, free: d.left };
  }
  return null;
}

/** How many different orders hold goods. */
export const ordersOf = (stock: ItemStock): number => new Set(stock.reservedParts.map((r) => r.salesOrderId)).size;

/** What a place is called: with its warehouse as soon as the company has more than one. */
export function placeNames(locations: readonly { id: string; name: string; warehouseId: string | null }[], warehouses: readonly Warehouse[]): Map<string, string> {
  return new Map(locations.map((l) => [l.id, [warehouses.length > 1 ? warehouses.find((w) => w.id === l.warehouseId)?.name : undefined, l.name].filter((x) => x !== undefined).join(' · ')]));
}
