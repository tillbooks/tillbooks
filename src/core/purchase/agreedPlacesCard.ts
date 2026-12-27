/**
 * What the card of a waiting `po_upsert` or `po_send` says about the places of the agreement (D02 section 7h): the lines
 * whose goods would go elsewhere than agreed, or for which nobody said where. Read live and by the function every read of
 * an order uses (`agreedPlaces`), over the lines the save would write. Reads only. §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { bookToday } from '../time/day.js';
import { agreedPlaces, placeName, placeOf } from './linePlaces.js';
import { orderHeadOf } from './orderHead.js';
import { itemNameOf, readPo, readPoLines } from './poShared.js';
import type { PoLineRow } from './poShared.js';
import { poKindOf, prepareCallOff } from './poW3.js';
import type { CallOffLineInput, PoW3LineRow } from './poW3.js';

export interface OtherPlaceView {
  position: number;
  item: string | null;
  /** The place the agreement line names. */
  agreed: string | null;
  /** Where the goods would go; null when nobody said, so the receipt says it. */
  goesTo: string | null;
}

interface PlacedLine {
  blanketLineId: string | null;
  locationId: string | null;
  item: string | null;
}

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/** The lines of the waiting act that do not go where the agreement says. Empty for every other verb. */
export function otherPlacesOf(ctx: WorkspaceContext, verb: string, payload: Readonly<Record<string, unknown>>): OtherPlaceView[] {
  if (verb !== 'po_upsert' && verb !== 'po_send') return [];
  const existing = text(payload.poId) === null ? undefined : readPo(ctx, payload.poId as string);
  // An order that does not exist is refused by the save.
  if (existing === undefined && (verb === 'po_send' || text(payload.poId) !== null || typeof payload.supplierContactId !== 'string')) return [];
  if ((existing !== undefined ? poKindOf(existing) : payload.kind) === 'blanket') return [];
  const call = verb === 'po_upsert' ? payload : {};
  const head = orderHeadOf(ctx, call as { supplierContactId?: string; currency?: string; blanketId?: string | null }, existing);
  if (head.blanketId === null) return [];
  const stands = existing as { order_date?: string | null; location_id?: string | null; deliver_to_kind?: string | null } | undefined;
  let lines: PlacedLine[];
  if (Array.isArray(call.lines)) {
    const named = call.lines.map((l) => (l ?? {}) as CallOffLineInput);
    const orderDate = text(call.orderDate) ?? stands?.order_date ?? bookToday(ctx);
    const drawn = prepareCallOff(ctx, { blanketId: head.blanketId, supplierContactId: head.supplierContactId, orderDate, currency: head.currency, ...(existing !== undefined ? { poId: existing.id } : {}) }, named);
    // What the save refuses says so itself; until then a line that names its agreement line is compared as it stands.
    lines = (drawn.ok ? (drawn as unknown as { lines: CallOffLineInput[] }).lines : named).map((l) => ({
      blanketLineId: text(l.blanketLineId),
      locationId: placeOf({ location_id: l.locationId }),
      item: itemNameOf(ctx, text(l.itemId)) ?? text(l.description),
    }));
  } else {
    lines = existing === undefined ? [] : (readPoLines(ctx, existing.id) as (PoLineRow & PoW3LineRow)[]).map((l) => ({ blanketLineId: l.blanket_line_id ?? null, locationId: placeOf(l), item: itemNameOf(ctx, l.item_id) ?? l.description }));
  }
  const locationId = call.locationId === undefined ? (stands?.location_id ?? null) : text(call.locationId);
  const deliverToKind = call.deliverToKind === undefined ? (stands?.deliver_to_kind ?? null) : text(call.deliverToKind);
  return agreedPlaces(ctx, { blanketId: head.blanketId, locationId, deliverToKind }, lines).flatMap((place, i) => {
    if (place === null || place.agreedPlaceDiffers === false) return [];
    const line = lines[i]!;
    return [{ position: i + 1, item: line.item, agreed: place.agreedLocationName, goesTo: placeName(ctx, line.locationId ?? locationId) }];
  });
}
