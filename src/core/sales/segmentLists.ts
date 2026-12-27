/**
 * D00 US-D00.4: which segment price lists reach a customer, read in ONE place.
 *
 * A contact carries its segments as `contact.segments`, a JSON list C00 writes (`normalizeTags`: trimmed, one value
 * whatever its case, the order kept). Until 22.12.2026 the resolver and the price guard looked for a column
 * `contact.segment` that no schema creates, so a list for a segment priced nobody. Both read this module now.
 *
 * A segment names a list when both are the same tag by C00's own rule (`segmentKey`). The lists come back in the
 * order of the segments ON THE CONTACT, which is what `items.price.segment_order` = `contact_order` prices by.
 * Pure reads, every one scoped to `ctx.workspaceId` (§H-TENANT). This module imports nothing but types, so the dial
 * map may read it too.
 */
import type { WorkspaceContext } from '../context.js';

/** One segment price list that reaches a customer. */
export interface SegmentList {
  priceListId: string;
  /** The segment as the list names it. */
  segment: string;
}

/** The identity of a tag: C00 dedupes tags trimmed and without their case, so a list matches them the same way. */
export function segmentKey(segment: string): string {
  return segment.trim().toLowerCase();
}

/** A stored tag array; anything malformed reads as no tags, as every contact read does. */
export function parseTags(raw: string | null | undefined): string[] {
  if (raw === null || raw === undefined || raw.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/** The segments of a contact, in the order they stand on it. An unknown or foreign contact has none. */
export function segmentsOfContact(ctx: WorkspaceContext, contactId: string): string[] {
  const row = ctx.store.db.prepare('SELECT segments FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, contactId) as
    | { segments: string | null }
    | undefined;
  return parseTags(row?.segments);
}

/**
 * The price lists of `segments`, in the order of the segments. One segment holds one list (`scope_taken`); two lists
 * whose names differ only in case (possible in a book of before this rule) come exact name first, then the older one.
 */
export function listsOfSegments(ctx: WorkspaceContext, segments: readonly string[]): SegmentList[] {
  if (segments.length === 0) return [];
  const rows = ctx.store.db
    .prepare('SELECT id, segment FROM price_list WHERE workspace_id = ? AND segment IS NOT NULL ORDER BY created_at, rowid')
    .all(ctx.workspaceId) as { id: string; segment: string }[];
  const out: SegmentList[] = [];
  const seen = new Set<string>();
  for (const segment of segments) {
    const key = segmentKey(segment);
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    const hits = rows.filter((r) => segmentKey(r.segment) === key);
    hits.sort((a, b) => Number(b.segment === segment) - Number(a.segment === segment));
    for (const h of hits) out.push({ priceListId: h.id, segment: h.segment });
  }
  return out;
}

/** Of those lists, the ones holding a row that prices, or may once accepted (anything but rejected), in order. */
export function pricingListIds(ctx: WorkspaceContext, segments: readonly string[]): string[] {
  return listsThatPrice(ctx, listsOfSegments(ctx, segments).map((l) => l.priceListId));
}

/** The contact's own price lists that hold such a row. */
export function ownPricingListIds(ctx: WorkspaceContext, contactId: string): string[] {
  const own = ctx.store.db.prepare('SELECT id FROM price_list WHERE workspace_id = ? AND contact_id = ? ORDER BY created_at, rowid').all(ctx.workspaceId, contactId) as { id: string }[];
  return listsThatPrice(ctx, own.map((l) => l.id));
}

function listsThatPrice(ctx: WorkspaceContext, listIds: readonly string[]): string[] {
  const row = (table: 'price_list_item' | 'price_list_group_price') =>
    ctx.store.db.prepare(`SELECT 1 AS x FROM ${table} WHERE workspace_id = ? AND price_list_id = ? AND (status IS NULL OR status <> 'rejected') LIMIT 1`);
  const items = row('price_list_item');
  const groups = row('price_list_group_price');
  return listIds.filter((id) => items.get(ctx.workspaceId, id) !== undefined || groups.get(ctx.workspaceId, id) !== undefined);
}

/**
 * Whether giving a contact the segments `next` changes which price lists reach it, or their order: then the change
 * moves the customer's prices as surely as a list's new scope does (`writeListScope`), and answers the first list
 * gained, lost or moved. Undefined when no price can move.
 */
export function segmentChangeMovesPrices(ctx: WorkspaceContext, contactId: string, next: readonly string[]): { priceListId: string } | undefined {
  const before = pricingListIds(ctx, segmentsOfContact(ctx, contactId));
  const after = pricingListIds(ctx, next);
  for (let i = 0; i < Math.max(before.length, after.length); i += 1) {
    if (before[i] !== after[i]) return { priceListId: (after[i] ?? before[i]) as string };
  }
  return undefined;
}

/**
 * Whether merging `sourceId` into `targetId` can change what one of the two pays: they are reached by other segment
 * lists, or one of them has a list of its own. The dial's question (an agent drafts such a merge under `catalog`);
 * `guardCustomerPrices` compares the prices themselves.
 */
export function mergeMovesPrices(ctx: WorkspaceContext, sourceId: string, targetId: string): boolean {
  if (sourceId === targetId) return false;
  if (ownPricingListIds(ctx, sourceId).length > 0 || ownPricingListIds(ctx, targetId).length > 0) return true;
  const source = pricingListIds(ctx, segmentsOfContact(ctx, sourceId));
  const target = pricingListIds(ctx, segmentsOfContact(ctx, targetId));
  return source.length !== target.length || source.some((id, i) => id !== target[i]);
}

/** The contact that survives a chain of merges (the contact itself when it is not merged; bounded against a cycle). */
export function survivorOf(ctx: WorkspaceContext, contactId: string): string {
  const next = ctx.store.db.prepare('SELECT merged_into_id AS m FROM contact WHERE workspace_id = ? AND id = ?');
  let id = contactId;
  for (let hops = 0; hops < 50; hops += 1) {
    const m = (next.get(ctx.workspaceId, id) as { m: string | null } | undefined)?.m;
    if (typeof m !== 'string') break;
    id = m;
  }
  return id;
}

/** Every segment a customer or a price list carries, as its key. A merged contact carries none: the one that is left does. */
export function segmentsInUse(ctx: WorkspaceContext): Set<string> {
  const contacts = ctx.store.db.prepare('SELECT DISTINCT segments AS s FROM contact WHERE workspace_id = ? AND segments IS NOT NULL AND merged_into_id IS NULL').all(ctx.workspaceId) as { s: string }[];
  const lists = ctx.store.db.prepare('SELECT segment AS s FROM price_list WHERE workspace_id = ? AND segment IS NOT NULL').all(ctx.workspaceId) as { s: string }[];
  return new Set([...contacts.flatMap((c) => parseTags(c.s)), ...lists.map((l) => l.s)].map(segmentKey));
}
