/**
 * D00 US-D00.4: WHO PAYS ANOTHER PRICE BECAUSE OF A SEGMENT LIST, as a read (`price_lists_list {segmentEffects}`).
 *
 * Until 22.12.2026 a segment price list priced nobody (`./segmentLists.ts`). The day a book is upgraded its segment
 * lists start to price, so the owner needs to see whom that moves before the next invoice. `before` is the resolver
 * without its segment level, exactly the price of before; `after` is the price in force. The same read answers the
 * question later too: what do my segment lists change?
 *
 * Asked per customer and item the lists can reach, at the day and at every later day a price can move: a row of a
 * segment list starts or has ended, or the customer's own list has ended and stops hiding the segment. In every unit
 * and from every quantity a row names; a later day is named only when it changes what the day before said. An archived
 * customer is in the answer, marked `archived`: with a reason they still take an invoice, at the segment price.
 * Reads only, §H-TENANT, bounded: `limit` counts customer and item pairs.
 */
import type { WorkspaceContext } from '../context.js';
import { err, ok, type Result } from '../result.js';
import { dayPoints, quantityPoints, type StepRow } from './priceSteps.js';
import { isValidRateDate, toIsoDay } from '../vat/rateEras.js';
import { readerOf } from '../store/readerOf.js';
import { bookToday } from './documentNumbering.js';
import { getSetting } from '../settings/settings.js';
import { listsOfSegments, parseTags } from './segmentLists.js';
import { chargedPrice } from './chargedPrice.js';
import type { CompetingPrice, SegmentOrder } from './priceLists.js';

export const SEGMENT_EFFECTS_LIMIT = 200;
export const SEGMENT_EFFECTS_MAX_LIMIT = 1000;

type PriceSide = { priceMinor: number; currency: string; source: string } | { error: string };

export interface SegmentEffect {
  contactId: string;
  contactName: string;
  /** The customer is archived (an invoice needs `overrideReason`). */
  archived?: true;
  itemId: string;
  itemName: string;
  itemSku: string | null;
  /** The day from which the price is this one: `at`, or a later day a list starts or has ended. */
  at: string;
  /** The unit and quantity asked for (null: the stock unit). */
  unit: string | null;
  quantityMilli: number;
  before: PriceSide;
  after: PriceSide & { priceListId?: string; segment?: string; segmentRule?: SegmentOrder; competing?: CompetingPrice[] };
}

interface Row extends StepRow {
  item_id: string;
}

/** The rows of a list that price an item now or later: its own rows, and its group rows per item of the group. */
function rowsOf(ctx: WorkspaceContext, priceListId: string, at: string): Row[] {
  const live = "(r.status IS NULL OR r.status = 'accepted') AND (r.valid_to IS NULL OR r.valid_to >= ?) AND i.archived = 0";
  return [
    ...ctx.store.db
      .prepare(`SELECT r.item_id, r.valid_from, r.valid_to, r.unit, r.min_qty_milli FROM price_list_item r JOIN item i ON i.workspace_id = r.workspace_id AND i.id = r.item_id WHERE r.workspace_id = ? AND r.price_list_id = ? AND ${live}`)
      .all(ctx.workspaceId, priceListId, at),
    ...ctx.store.db
      .prepare(`SELECT i.id AS item_id, r.valid_from, r.valid_to, r.unit, r.min_qty_milli FROM price_list_group_price r JOIN item i ON i.workspace_id = r.workspace_id AND i.price_group = r.price_group WHERE r.workspace_id = ? AND r.price_list_id = ? AND ${live}`)
      .all(ctx.workspaceId, priceListId, at),
  ] as Row[];
}

export function segmentEffects(given: WorkspaceContext, input: { at?: string; limit?: number; offset?: number }): Result {
  const ctx = readerOf(given);
  if (input.at !== undefined && !isValidRateDate(input.at)) return err('invalid_input', { field: 'at' });
  const at = input.at !== undefined ? toIsoDay(input.at) : bookToday(ctx);
  const limit = input.limit ?? SEGMENT_EFFECTS_LIMIT;
  const offset = input.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > SEGMENT_EFFECTS_MAX_LIMIT) return err('invalid_input', { field: 'limit', max: SEGMENT_EFFECTS_MAX_LIMIT });
  if (!Number.isInteger(offset) || offset < 0) return err('invalid_input', { field: 'offset' });

  // A merged customer takes no new document: the survivor stands here. An archived one does, with a reason.
  const contacts = ctx.store.db
    .prepare("SELECT id, name, segments, archived FROM contact WHERE workspace_id = ? AND merged_into_id IS NULL AND segments <> '[]' ORDER BY name, id")
    .all(ctx.workspaceId) as { id: string; name: string; segments: string; archived: number }[];
  // What a set of lists can price, once per set: item -> the rows that do.
  const byLists = new Map<string, Map<string, Row[]>>();
  const rowsByItem = (listIds: readonly string[]) => {
    const key = listIds.join('|');
    const known = byLists.get(key);
    if (known !== undefined) return known;
    const items = new Map<string, Row[]>();
    for (const r of listIds.flatMap((id) => rowsOf(ctx, id, at))) items.set(r.item_id, [...(items.get(r.item_id) ?? []), r]);
    const sorted = new Map([...items.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
    byLists.set(key, sorted);
    return sorted;
  };
  const ownLists = ctx.store.db.prepare('SELECT id FROM price_list WHERE workspace_id = ? AND contact_id = ?');

  const item = ctx.store.db.prepare('SELECT name, item_sku, unit FROM item WHERE workspace_id = ? AND id = ?');
  const changes: SegmentEffect[] = [];
  let pairs = 0;
  let checked = 0;
  for (const c of contacts) {
    const lists = listsOfSegments(ctx, parseTags(c.segments));
    if (lists.length === 0) continue;
    const items = rowsByItem(lists.map((l) => l.priceListId));
    if (pairs + items.size <= offset || checked >= limit) {
      pairs += items.size;
      continue;
    }
    const own = (ownLists.all(ctx.workspaceId, c.id) as { id: string }[]).flatMap((l) => rowsOf(ctx, l.id, at));
    for (const [itemId, segmentRows] of items) {
      const index = pairs;
      pairs += 1;
      if (index < offset || checked >= limit) continue;
      checked += 1;
      const head = item.get(ctx.workspaceId, itemId) as { name: string; item_sku: string | null; unit: string | null };
      // Every row that can apply counts, the customer's own too: it hides the segment from its break on and until it ends.
      const rows = [...segmentRows, ...own.filter((r) => r.item_id === itemId)];
      const days = dayPoints(ctx, itemId, rows, at);
      const units = [...new Set<string | null>([null, ...segmentRows.map((r) => (r.unit === head.unit ? null : r.unit))])].sort((a, b) => ((a ?? '') < (b ?? '') ? -1 : 1));
      const terms = units.flatMap((unit) => {
        const q = quantityPoints(ctx, itemId, unit, rows, days);
        return [...q.at.sort((a, b) => a - b), ...q.below].map((quantityMilli) => ({ unit, quantityMilli, below: q.below.includes(quantityMilli) }));
      });
      const first = changes.length;
      const said = new Map<(typeof terms)[number], { before: PriceSide; after: PriceSide }>();
      for (const day of days) {
        for (const p of terms) {
          const ask = { itemId, contactId: c.id, at: day, quantityMilli: p.quantityMilli, ...(p.unit !== null ? { unit: p.unit } : {}) };
          const before = side(chargedPrice(ctx, ask, { ignoreSegments: true }));
          const after = side(chargedPrice(ctx, ask));
          const last = said.get(p);
          said.set(p, { before, after });
          if (same(before, after) || (last !== undefined && same(last.before, before) && same(last.after, after))) continue;
          // A quantity below a break is named only when no whole step of the day says the same.
          if (p.below && changes.slice(first).some((m) => m.at === day && m.unit === p.unit && same(m.before, before) && same(m.after, after))) continue;
          changes.push({
            contactId: c.id, contactName: c.name, ...(c.archived === 1 ? { archived: true as const } : {}),
            itemId, itemName: head.name, itemSku: head.item_sku, at: day, unit: p.unit, quantityMilli: p.quantityMilli, before, after,
          });
        }
      }
    }
  }
  return ok({
    effects: {
      at,
      rule: getSetting<SegmentOrder>(ctx, 'items.price.segment_order'),
      changes,
      pairsTotal: pairs,
      pairsChecked: checked,
      nextOffset: offset + checked < pairs && checked > 0 ? offset + checked : null,
    },
  });
}

function side(r: Result): SegmentEffect['after'] {
  if (!r.ok) return { error: (r as unknown as { error: string }).error };
  const v = r as unknown as { priceMinor: number; currency: string; source: string; priceListId?: string; segment?: string; segmentRule?: SegmentOrder; competing?: CompetingPrice[] };
  return {
    priceMinor: v.priceMinor,
    currency: v.currency,
    source: v.source,
    ...(v.priceListId !== undefined ? { priceListId: v.priceListId } : {}),
    ...(v.segment !== undefined ? { segment: v.segment } : {}),
    ...(v.competing !== undefined ? { segmentRule: v.segmentRule as SegmentOrder, competing: v.competing } : {}),
  };
}

function same(a: PriceSide, b: PriceSide): boolean {
  if ('error' in a || 'error' in b) return 'error' in a && 'error' in b && a.error === b.error;
  return a.priceMinor === b.priceMinor && a.currency === b.currency;
}
