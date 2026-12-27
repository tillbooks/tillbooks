/**
 * D00 US-D00.48 (critic 22.12.2026, F2): THE ONE CHECK OF WHAT A CUSTOMER PAYS under `items.price.approval`.
 *
 * `guardItemPrices` holds the prices of an item, `priceRowStore.ts` the rows and the scope of a list. The third thing
 * that decides a price is WHO THE CUSTOMER IS: their segments, their own list, and, once two contacts are merged, the
 * contact that survives. Every write of those facts runs inside `guardCustomerPrices`, and the rule is on the outcome,
 * not on the verb: while the setting is `by_other`, every named customer is asked for every price the lists around
 * them can move, before the write and after it, in one transaction. A merged customer is asked for as the contact that
 * survives. One price that moved rolls the write back, and the refusal `price_change_needs_approval` names the prices.
 * A write that moves no price passes. `test/masterdata/customer-price-guard.test.mjs` walks the source and fails any
 * writer of `contact.segments` or `contact.merged_into_id` outside it.
 *
 * Asked besides the price of the day, because one person could otherwise arrange it before a second one looks:
 *   - `onceAccepted`: with the waiting rows of the segment lists counted as accepted. Whoever accepts such a row decides
 *     a list price, not that this customer joins the segment.
 *   - `whenOwnListEnds`: for changed segments, without the customer's own list, which hides them until it ends.
 *
 * ONE MOVE IS LET THROUGH, because it does wait for the second person: the merge copies the own list of the merged
 * customer to the survivor as `pending` rows (`repointContactLists`). Until they are accepted the customer pays what
 * they would pay without a list of their own, and the answer of the merge names those prices (`pricesWaiting`).
 *
 * Outside: `items.price.segment_order` and the other price settings (human-only, recorded on US-A44.149). Off (the default): the write runs, nothing is read. §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { err, type Result } from '../result.js';
import { readerOf } from '../store/readerOf.js';
import { bookToday } from './documentNumbering.js';
import { stockUnitOf, unitsOn } from './itemUnits.js';
import { unitsOf } from './priceGuard.js';
import { dayPoints, quantityPoints, type StepRow } from './priceSteps.js';
import { priceApprovalOn } from './priceRowStore.js';
import { chargedPrice } from './chargedPrice.js';
import { siteScopeOn } from './priceLists.js';
import { ownPricingListIds, pricingListIds, segmentsOfContact, survivorOf } from './segmentLists.js';

/** The write: a contact that gets other segments, or one that is merged into another. */
export type CustomerPriceMove = { contactId: string; segments: readonly string[] } | { contactId: string; into: string };

/** What is paid: a price, or the code of the refusal a line would get. */
export type PaidPrice = { priceMinor: number; currency: string } | { error: string };

/** One price the write would move, as the refusal and the merge's answer name it. */
export interface MovedPrice {
  contactId: string;
  contactName: string;
  itemId: string;
  itemName: string;
  itemSku: string | null;
  at: string;
  unit: string | null;
  quantityMilli: number;
  /** The price of a line that ships from this warehouse. */
  warehouseId?: string;
  before: PaidPrice;
  after: PaidPrice;
  /** Moves when a waiting row of a segment list is accepted, not today. */
  onceAccepted?: true;
  /** Moves when the customer's own list ends, not today. */
  whenOwnListEnds?: true;
}

/** How many moved prices an answer names (`pricesMore` says there are others). */
export const MOVED_PRICES_NAMED = 20;
/** The most prices one write compares under the lock; above it the write is refused, never let through unread. */
export const CUSTOMER_GUARD_MAX_PRICES = 20_000;

/** The lists that price a contact: its own, and those of its segments in order. */
interface Reach {
  own: string[];
  segments: string[];
}
const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
const sameReach = (a: Reach, b: Reach): boolean => sameList(a.own, b.own) && sameList(a.segments, b.segments);
const reachOf = (ctx: WorkspaceContext, contactId: string): Reach => ({
  own: ownPricingListIds(ctx, contactId),
  segments: pricingListIds(ctx, segmentsOfContact(ctx, contactId)),
});

interface Point {
  itemId: string;
  unit: string | null;
  at: string;
  quantityMilli: number;
  warehouseId?: string;
}

interface ListRow extends StepRow {
  item_id: string;
}

/**
 * Every point at which one of these lists can price an item, one per step (`priceSteps.ts`): the items they hold, in
 * every unit the item is sold in, from every break and on every day. A warehouse list stands under the customer's
 * lists, so where such lists are on, each point is asked for its warehouse too.
 */
function pointsOf(ctx: WorkspaceContext, listIds: readonly string[]): Point[] {
  const today = bookToday(ctx);
  const live = "(r.status IS NULL OR r.status <> 'rejected') AND (r.valid_to IS NULL OR r.valid_to >= ?)";
  const itemRows = ctx.store.db.prepare(`SELECT r.item_id, r.valid_from, r.valid_to, r.unit, r.min_qty_milli FROM price_list_item r WHERE r.workspace_id = ? AND r.price_list_id = ? AND ${live}`);
  const groupRows = ctx.store.db.prepare(
    `SELECT i.id AS item_id, r.valid_from, r.valid_to, r.unit, r.min_qty_milli FROM price_list_group_price r
       JOIN item i ON i.workspace_id = r.workspace_id AND i.price_group = r.price_group WHERE r.workspace_id = ? AND r.price_list_id = ? AND ${live}`,
  );
  const rowsOf = (id: string) => [...itemRows.all(ctx.workspaceId, id, today), ...groupRows.all(ctx.workspaceId, id, today)] as ListRow[];
  const byItem = new Map<string, { rows: ListRow[]; warehouses: Set<string> }>();
  for (const r of listIds.flatMap(rowsOf)) {
    const of = byItem.get(r.item_id) ?? { rows: [], warehouses: new Set() };
    byItem.set(r.item_id, of);
    of.rows.push(r);
  }
  if (siteScopeOn(ctx)) {
    const sites = ctx.store.db.prepare('SELECT id, warehouse_id AS w FROM price_list WHERE workspace_id = ? AND warehouse_id IS NOT NULL').all(ctx.workspaceId) as { id: string; w: string }[];
    for (const site of sites) {
      for (const r of rowsOf(site.id)) {
        const of = byItem.get(r.item_id);
        of?.rows.push(r);
        of?.warehouses.add(site.w);
      }
    }
  }
  const out: Point[] = [];
  for (const [itemId, of] of [...byItem].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const days = dayPoints(ctx, itemId, of.rows, today);
    const stock = stockUnitOf(ctx, itemId);
    const units = new Set<string | null>([null, ...(unitsOn(ctx) ? unitsOf(ctx, itemId).map((u) => (u === stock ? null : u)) : [])]);
    const terms = [...units].map((unit) => ({ unit, ...quantityPoints(ctx, itemId, unit, of.rows, days) }));
    for (const at of days) {
      for (const { unit, at: from, below } of terms) {
        for (const quantityMilli of [...from, ...below]) {
          out.push({ itemId, unit, at, quantityMilli });
          for (const warehouseId of of.warehouses) out.push({ itemId, unit, at, quantityMilli, warehouseId });
        }
      }
    }
  }
  return out;
}

type World = { waitingSegments?: true; ignoreContactLists?: true };
const WORLDS: readonly World[] = [{}, { waitingSegments: true }, { ignoreContactLists: true }, { ignoreContactLists: true, waitingSegments: true }];

const samePaid = (a: PaidPrice, b: PaidPrice): boolean =>
  'error' in a || 'error' in b ? 'error' in a && 'error' in b && a.error === b.error : a.priceMinor === b.priceMinor && a.currency === b.currency;

interface Paid {
  value: PaidPrice;
  /** The row of the customer's own list that answered, and what they would pay without that list. */
  own?: { rowId: string; group: boolean; without: PaidPrice };
}

function paid(ctx: WorkspaceContext, contactId: string, p: Point, world: World): Paid {
  const ask = { itemId: p.itemId, contactId, at: p.at, quantityMilli: p.quantityMilli, ...(p.unit !== null ? { unit: p.unit } : {}), ...(p.warehouseId !== undefined ? { warehouseId: p.warehouseId } : {}) };
  const r = chargedPrice(ctx, ask, { ignoreArchived: true, ...world });
  if (!r.ok) return { value: { error: (r as unknown as { error: string }).error } };
  const v = r as unknown as { priceMinor: number; currency: string; source: string; priceRowId?: string; viaGroup?: boolean };
  const value = { priceMinor: v.priceMinor, currency: v.currency };
  if (v.source !== 'contact' || v.priceRowId === undefined) return { value };
  return { value, own: { rowId: v.priceRowId, group: v.viaGroup === true, without: paid(ctx, contactId, p, { ...world, ignoreContactLists: true }).value } };
}

/** Whether an own row of the merged customer waits, as this write copied it, on a list of the survivor. */
function waitsAtSurvivor(ctx: WorkspaceContext, row: { rowId: string; group: boolean }, survivorId: string): boolean {
  const table = row.group ? 'price_list_group_price' : 'price_list_item';
  const same = [row.group ? 'price_group' : 'item_id', 'price_minor', ...(row.group ? ['adjust_minor', 'adjust_bp'] : []), 'currency', 'valid_from', 'valid_to', 'unit', 'min_qty_milli', 'created_at'];
  return (
    ctx.store.db
      .prepare(
        `SELECT 1 AS x FROM ${table} was JOIN ${table} now ON now.workspace_id = was.workspace_id AND now.id <> was.id AND ${same.map((c) => `now.${c} IS was.${c}`).join(' AND ')}
           JOIN price_list l ON l.workspace_id = now.workspace_id AND l.id = now.price_list_id
          WHERE was.workspace_id = ? AND was.id = ? AND l.contact_id = ? AND now.status = 'pending' LIMIT 1`,
      )
      .get(ctx.workspaceId, row.rowId, survivorId) !== undefined
  );
}

/** Whether a row of the list waits for a second person. */
function rowWaits(ctx: WorkspaceContext, priceListId: string): boolean {
  return (['price_list_item', 'price_list_group_price'] as const).some(
    (table) => ctx.store.db.prepare(`SELECT 1 AS x FROM ${table} WHERE workspace_id = ? AND price_list_id = ? AND status = 'pending' LIMIT 1`).get(ctx.workspaceId, priceListId) !== undefined,
  );
}

class CustomerPriceMoved extends Error {
  constructor(readonly refusal: Result) {
    super('price_change_needs_approval');
  }
}

const HINT = {
  segments: 'make a price list for the customer (its prices wait for another person), or a person who may change settings switches items.price.approval off for the change and on again',
  merge: 'a person who may change settings switches items.price.approval off for the merge and on again, or both contacts get the same prices first (a price list for the customer: its prices wait for another person)',
} as const;

/**
 * Run `write` under the check. Off: `write()` itself. A refusal of `write` is returned as it is. When the merge left
 * own prices waiting, its answer carries `pricesWaiting` (at most `MOVED_PRICES_NAMED`).
 */
export function guardCustomerPrices(ctx: WorkspaceContext, move: CustomerPriceMove, write: () => Result, cap: number = CUSTOMER_GUARD_MAX_PRICES): Result {
  if (!priceApprovalOn(ctx)) return write();
  const merging = 'into' in move;
  const refuse = (detail: Record<string, unknown>, reason: string): never => {
    throw new CustomerPriceMoved(err('price_change_needs_approval', { contactId: move.contactId, ...detail, setting: 'items.price.approval', reason, hint: merging ? HINT.merge : HINT.segments }));
  };
  try {
    return ctx.store.tx(() => {
      const read = readerOf(ctx);
      const people = (merging ? [move.contactId, move.into] : [move.contactId]).map((id) => {
        const payer = survivorOf(ctx, id);
        return { id, payer, reach: reachOf(ctx, payer) };
      });
      const next: Reach[] = people.map((p) => (merging ? (people.at(-1) as (typeof people)[number]).reach : { own: p.reach.own, segments: pricingListIds(ctx, move.segments) }));
      const expected = people.some((p, i) => !sameReach(p.reach, next[i] as Reach));
      const listIds = [...new Set([...people.map((p) => p.reach), ...next].flatMap((r) => [...r.own, ...r.segments]))];
      const points = expected ? pointsOf(read, listIds) : [];
      // The worlds worth asking: waiting segment rows when the segments change, the end of an own list when it stays.
      const worlds = people.map((p, i) => {
        const to = next[i] as Reach;
        if (sameReach(p.reach, to)) return [];
        const segmentsMove = !sameList(p.reach.segments, to.segments);
        const waits = segmentsMove && [...p.reach.segments, ...to.segments].some((id) => rowWaits(ctx, id));
        return WORLDS.filter((w) => (w.waitingSegments !== true || waits) && (w.ignoreContactLists !== true || (segmentsMove && !merging && to.own.length > 0)));
      });
      const asked = points.length * worlds.flat().length;
      const readable = asked <= cap;
      const before = readable ? people.map((p, i) => (worlds[i] as World[]).map((world) => points.map((point) => paid(read, p.payer, point, world)))) : [];

      const result = write();
      if (!result.ok) return result;

      const moved: MovedPrice[] = [];
      const waiting: MovedPrice[] = [];
      let more = false;
      const nameOf = ctx.store.db.prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?');
      const itemOf = ctx.store.db.prepare('SELECT name, item_sku AS sku FROM item WHERE workspace_id = ? AND id = ?');
      for (const [i, p] of people.entries()) {
        const payer = survivorOf(ctx, p.id);
        const reach = reachOf(ctx, payer);
        if (sameReach(reach, p.reach)) continue;
        // The write did something it did not announce: its prices were not read before it, so it does not pass unread.
        if (!expected || !sameList(reach.segments, (next[i] as Reach).segments)) refuse({}, 'this change reaches a price list that was not compared');
        if (!readable) refuse({ probes: asked, cap }, 'too many prices to compare in one write');
        for (const [w, world] of (worlds[i] as World[]).entries()) {
          for (const [k, point] of points.entries()) {
            const was = before[i]?.[w]?.[k] as Paid;
            const now = paid(read, payer, point, world);
            if (samePaid(now.value, was.value)) continue;
            const waits = was.own !== undefined && samePaid(now.value, was.own.without) && waitsAtSurvivor(ctx, was.own, payer);
            const into = waits ? waiting : moved;
            // One line per change: the same step from the same price to the same price is said once.
            const named = into.some(
              (m) => m.contactId === p.id && m.itemId === point.itemId && m.at === point.at && m.unit === point.unit && (m.quantityMilli === point.quantityMilli || (samePaid(m.before, was.value) && samePaid(m.after, now.value))),
            );
            if (named) continue;
            if (into.length >= MOVED_PRICES_NAMED) {
              if (!waits) more = true;
              continue;
            }
            const item = itemOf.get(ctx.workspaceId, point.itemId) as { name: string; sku: string | null };
            into.push({
              contactId: p.id,
              contactName: (nameOf.get(ctx.workspaceId, p.id) as { name: string }).name,
              itemId: point.itemId,
              itemName: item.name,
              itemSku: item.sku,
              at: point.at,
              unit: point.unit,
              quantityMilli: point.quantityMilli,
              ...(point.warehouseId !== undefined ? { warehouseId: point.warehouseId } : {}),
              before: was.value,
              after: now.value,
              ...(world.waitingSegments === true ? { onceAccepted: true } : {}),
              ...(world.ignoreContactLists === true ? { whenOwnListEnds: true } : {}),
            });
          }
          if (more) break;
        }
      }
      if (moved.length > 0) {
        refuse(
          { prices: moved, ...(more ? { pricesMore: true } : {}) },
          merging ? 'the merge gives a customer other prices' : 'these segments give the customer other prices',
        );
      }
      return waiting.length > 0 ? { ...result, pricesWaiting: waiting } : result;
    });
  } catch (e) {
    if (!(e instanceof CustomerPriceMoved)) throw e;
    return e.refusal;
  }
}
