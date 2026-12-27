/**
 * What the tab «Einkauf» draws. The suppliers and their prices come from `supplier_price_list` and
 * `procurement_item_price_trend`; an opened supplier's orders from the orders themselves (`po_get`) and the lines of their
 * receipts, matched line by line. Pure, no figure is made up.
 */
export interface PriceRow {
  id: string;
  supplierContactId: string;
  supplierSku: string | null;
  priceRappen: number;
  currency: string;
  validFrom: string;
  validTo: string | null;
  leadTimeDays: number | null;
  /** In the unit the price is for: with a carton of 12, 5 is five cartons. */
  minQty: number;
  rank: number | null;
  /** Null: the price is for one of the item's own unit. Else for a carton, a roll, of `purchaseFactor` own units. */
  purchaseUnit?: string | null;
  purchaseFactor?: number | null;
  /** The price of one own unit, in millionths of a franc. */
  unitPriceMicro?: number;
}
export interface TrendSeries {
  supplierId: string;
  name: string;
  points: { date: string; source: string; priceRappen: number; currency: string; qty?: number; ref: string }[];
}
/** One line of a purchase order as `po_get` answers it, with its order's head. */
export interface PoLine {
  id: string;
  itemId: string | null;
  qtyMilli: number;
  /** Null: nobody has said a price yet. That is no price, never 0.00. */
  unitPriceMicro: number | null;
  /** The price is for so many units. */
  priceUnit: number;
  /** Bought by the box: `qty` and the price are boxes of `purchaseFactor` stock units. */
  purchaseUnit: string | null;
  purchaseFactor: number | null;
  /** Accepted so far, in the unit it was ordered in. */
  received: number;
  expectedOn: string | null;
}
export interface Po {
  id: string;
  number: string;
  /** 'blanket' is a framework agreement. */
  kind: string;
  status: string;
  currency: string;
  orderDate: string;
  expectedOn: string | null;
  lines: PoLine[];
}
export interface Receipt {
  status: string;
  receivedAt: string;
  /** `waits`: how much of the line still waits for its check. It has come, only the order does not count it yet. */
  lines: { poLineId: string | null; waits: number }[];
}

/** A price as it was agreed: for one own unit, or for a pack of so many. */
export interface Price {
  minor: number;
  currency: string;
  pack: { unit: string; factor: number } | null;
  /** The same for one own unit, in millionths of a franc: a carton at 60.00 can be 5.0125 a piece. */
  each: number;
}
export interface DatedPrice {
  key: string;
  from: string;
  /** The last day it holds: its own end, or the day before the next one of the same quantity. Null: no end known. */
  to: string | null;
  /** In the item's own unit, whatever the price is for. */
  minQty: number;
  price: Price;
}
/** One line of an order: two lines of one order for the same item are two rows, each with its own goods. */
export interface OrderRow {
  key: string;
  number: string;
  poId: string;
  day: string;
  /** In the item's own unit. */
  qty: number;
  /** As it was ordered, when that was by the box. */
  packs: { n: number; unit: string } | null;
  price: { micro: number; currency: string } | null;
  /** What the price is for, when it is not one of the item's own unit. */
  per: { n: number; unit: string | null } | null;
  /** The first day goods of this line came. */
  arrived: string | null;
  /** What came of it and still waits for its inspection. */
  waits: number;
  /** Calendar days from the order to that day. */
  days: number | null;
  /** What is still to come of it, and when. */
  open: { qty: number; day: string | null } | null;
}
export type SupplierState = 'valid' | 'from' | 'expired' | 'later' | 'none';
export interface Supplier {
  id: string;
  name: string;
  main: boolean;
  rank: number | null;
  /** Today's price; null when none holds today. */
  price: Price | null;
  state: SupplierState;
  sku: string | null;
  leadDays: number | null;
  validTo: string | null;
  prices: DatedPrice[];
  /** What this supplier said last, also when it holds only from a later day: what the next price starts with. */
  newest: { price: Price; sku: string | null; leadDays: number | null } | null;
  /** The smallest quantity a price holds for today, when none holds for one unit. */
  fromQty: number | null;
  /** Has a price row: only then the company's order of suppliers can be read back. */
  listed: boolean;
  /** The numbers of the orders with this item, newest first. */
  orders: string[];
}

/** While `purchasing.price_valid_to` is off (as it is from the start) a price holds until the next one, whatever end a row still carries. */
export const heldUntil = <R extends { validTo: string | null }>(rows: readonly R[], ends: boolean): R[] => rows.map((r) => (ends ? r : { ...r, validTo: null }));

const DAY = 86_400_000;
const at = (day: string): number => Date.parse(`${day.slice(0, 10)}T00:00:00Z`);
export const daysBetween = (from: string, to: string): number => Math.round((at(to) - at(from)) / DAY);
const dayBefore = (day: string): string => new Date(at(day) - DAY).toISOString().slice(0, 10);
const dayAfter = (day: string): string => new Date(at(day) + DAY).toISOString().slice(0, 10);

/** Prices are kept in millionths of a franc: so many are one Rappen. */
export const MICRO = 10_000;
const packOf = (r: PriceRow): Price['pack'] => (typeof r.purchaseFactor === 'number' && r.purchaseFactor > 1 ? { unit: r.purchaseUnit ?? '', factor: r.purchaseFactor } : null);
const priceOf = (r: PriceRow): Price => ({ minor: r.priceRappen, currency: r.currency, pack: packOf(r), each: r.unitPriceMicro ?? r.priceRappen * MICRO });
/** From how many own units a price holds: the engine counts `minQty` in the unit the price is for. */
const fromOf = (r: PriceRow): number => (r.minQty > 1 ? r.minQty * (packOf(r)?.factor ?? 1) : 1);

/**
 * Which price held from when to when, for each quantity. The one that began last holds; when it ends by its own date, the one
 * before it holds again. Of two entries for one day the later entry (the later row) replaced the other.
 */
export function datedPrices(rows: readonly PriceRow[]): DatedPrice[] {
  return [...new Set(rows.map(fromOf))]
    .sort((a, b) => a - b)
    .flatMap((minQty) => {
      const own = rows.filter((r) => fromOf(r) === minQty);
      const turns = [...new Set(own.flatMap((r) => (r.validTo === null ? [r.validFrom] : [r.validFrom, dayAfter(r.validTo)])))].sort();
      const out: DatedPrice[] = [];
      turns.forEach((from, i) => {
        const holds = own.filter((r) => r.validFrom <= from && (r.validTo === null || r.validTo >= from)).reduce<PriceRow | null>((best, r) => (best === null || r.validFrom >= best.validFrom ? r : best), null);
        if (holds === null) return;
        const next = turns[i + 1];
        const to = next === undefined ? null : dayBefore(next);
        const last = out.at(-1);
        if (last !== undefined && last.key.startsWith(`${holds.id}:`) && last.to !== null && dayAfter(last.to) === from) last.to = to;
        else out.push({ key: `${holds.id}:${from}`, from, to, minQty, price: priceOf(holds) });
      });
      return out;
    });
}

const RECEIVED = 'posted';
/** The lines of these orders for this item, the newest order first. */
export function orderRows(itemId: string, orders: readonly Po[], receipts: readonly Receipt[]): OrderRow[] {
  // A framework agreement brings nothing itself: its call-offs are orders of their own.
  return orders
    .filter((po) => po.kind !== 'blanket')
    .sort((a, b) => b.orderDate.localeCompare(a.orderDate) || b.number.localeCompare(a.number))
    .flatMap((po) =>
      po.lines
        .filter((l) => l.itemId === itemId)
        .map((l): OrderRow => {
          const factor = l.purchaseUnit === null ? 1 : (l.purchaseFactor ?? 1);
          const arrived = receipts.filter((r) => r.status === RECEIVED && r.lines.some((x) => x.poLineId === l.id)).map((r) => r.receivedAt.slice(0, 10)).sort()[0] ?? null;
          const checked = receipts.reduce((n, r) => (r.status === RECEIVED ? n + r.lines.reduce((m, x) => (x.poLineId === l.id ? m + x.waits : m), 0) : n), 0);
          // In thousandths: 2.3 less 2 is 0.3 and nothing else.
          const left = Math.round(l.qtyMilli - (l.received + checked) * 1000) / 1000;
          const day = po.orderDate.slice(0, 10);
          return {
            key: l.id,
            number: po.number,
            poId: po.id,
            day,
            qty: (l.qtyMilli * factor) / 1000,
            packs: l.purchaseUnit === null ? null : { n: l.qtyMilli / 1000, unit: l.purchaseUnit },
            price: l.unitPriceMicro === null ? null : { micro: l.unitPriceMicro, currency: po.currency },
            per: l.purchaseUnit !== null || l.priceUnit > 1 ? { n: l.priceUnit, unit: l.purchaseUnit } : null,
            arrived,
            waits: checked * factor,
            days: arrived === null ? null : daysBetween(day, arrived),
            open: po.status === 'sent' && left > 0 ? { qty: Math.round(left * factor * 1000) / 1000, day: l.expectedOn ?? po.expectedOn } : null,
          };
        }),
    );
}

export function suppliersOf(input: {
  prices: readonly PriceRow[];
  current: readonly PriceRow[];
  series: readonly TrendSeries[];
  today: string;
}): Supplier[] {
  const { prices, current, series, today } = input;
  const names = new Map(series.map((s) => [s.supplierId, s.name]));
  const ids = [...new Set([...current.map((c) => c.supplierContactId), ...prices.map((p) => p.supplierContactId), ...series.map((s) => s.supplierId)])];
  const out = ids.map((id): Supplier => {
    // The engine answers the newest first and, for one day, the last entry first: turned round, the last entry wins.
    const own = prices.filter((p) => p.supplierContactId === id).reverse();
    const now = current.find((c) => c.supplierContactId === id);
    const newest = own.at(-1) ?? now;
    const last = now ?? newest;
    const rank = last?.rank ?? null;
    const orders = [...new Set((series.find((s) => s.supplierId === id)?.points ?? []).filter((p) => p.source === 'order').map((p) => p.ref))].reverse();
    // Prices that hold today, only not for a single unit.
    const larger = now === undefined ? own.filter((p) => p.validFrom <= today && (p.validTo === null || p.validTo >= today)).map(fromOf) : [];
    return {
      id,
      name: names.get(id) ?? '',
      main: rank === 1,
      rank,
      price: now === undefined ? null : priceOf(now),
      newest: newest === undefined ? null : { price: priceOf(newest), sku: newest.supplierSku ?? null, leadDays: newest.leadTimeDays ?? null },
      state: now !== undefined ? 'valid' : own.length === 0 ? 'none' : larger.length > 0 ? 'from' : own.every((p) => p.validFrom > today) ? 'later' : 'expired',
      sku: last?.supplierSku ?? null,
      leadDays: last?.leadTimeDays ?? null,
      validTo: last?.validTo ?? null,
      prices: datedPrices(own),
      fromQty: larger.length === 0 ? null : Math.min(...larger),
      listed: own.length > 0,
      orders,
    };
  });
  return out.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || Number(b.price !== null) - Number(a.price !== null) || a.name.localeCompare(b.name, 'de-CH'));
}

export const rankedNow = (suppliers: readonly Supplier[]): string[] => suppliers.filter((s) => s.rank !== null).map((s) => s.id);
