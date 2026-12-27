// D354 buy-places: one order, several branches. A line may name the place it is delivered to; a line that names none
// goes where the order goes. D02 section 7h, US-D02.88.

import { err, type Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import type { WorkspaceContext } from '../context.js';

interface PlaceRow {
  name: string;
  warehouse: string | null;
  address_line1: string | null;
  address_line2: string | null;
  postal_code: string | null;
  city: string | null;
  country_code: string | null;
}

/** The place a stored line names, or null. */
export function placeOf(line: object): string | null {
  const id = (line as { location_id?: string | null }).location_id;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/** The places the lines of an order already name: they stay usable with the setting off or the place archived. */
export function placesOn(lines: readonly object[]): ReadonlySet<string> {
  return new Set(lines.map(placeOf).filter((id): id is string => id !== null));
}

/** A place of this company that is not archived. §H-TENANT. */
export function placeInUse(ctx: WorkspaceContext, locationId: string): boolean {
  return ctx.store.db.prepare('SELECT 1 FROM stock_location WHERE workspace_id = ? AND id = ? AND archived = 0').get(ctx.workspaceId, locationId) !== undefined;
}

/** Why `locationId` cannot be named on a line, or null. `known`: the places already on the order. */
export function linePlaceProblem(ctx: WorkspaceContext, locationId: string, position: number, known?: ReadonlySet<string>): Result | null {
  if (known?.has(locationId) === true) return null;
  if (getSetting<boolean>(ctx, 'purchasing.line_places') !== true) return err('setting_off', { setting: 'purchasing.line_places', position });
  return placeInUse(ctx, locationId) ? null : err('invalid_reference', { locationId, position });
}

/** The place a copied line keeps while the setting is on; an archived one too, so that the receipt asks and nothing is lost. */
export function copiedPlace(ctx: WorkspaceContext, line: object): { locationId?: string } {
  const id = placeOf(line);
  return id !== null && getSetting<boolean>(ctx, 'purchasing.line_places') === true ? { locationId: id } : {};
}

/** The same when the setting took it away: said on the copy, with the place it had. Silent for a line that keeps its place. */
export function placesNotCopied(ctx: WorkspaceContext, lines: readonly object[]): Record<string, unknown>[] {
  return lines.flatMap((line, i) => (placeOf(line) === null || copiedPlace(ctx, line).locationId !== undefined ? [] : [placeCleared(ctx, i + 1, placeOf(line) as string)]));
}

/** `line_place_cleared`: the line had a place, and the call that wrote it again named none. */
export function placeCleared(ctx: WorkspaceContext, position: number, previous: string): Record<string, unknown> {
  return { code: 'line_place_cleared', position, previous, previousName: placeName(ctx, previous) };
}

/** What a call-off line says beside its own place: the agreed one, and whether the goods go elsewhere (null: nobody said where). */
export interface AgreedPlace {
  agreedLocationId: string;
  agreedLocationName: string | null;
  agreedPlaceDiffers: boolean | null;
}

/**
 * The agreed place against the one the goods go to, for every line of an order, worked out on every read and never stored
 * (D02 section 7h). The line's own place, else the order's; compared by id. Null for a line that draws on no agreement
 * line with a place, and for an order that goes straight to a customer. It corrects nothing and stops nothing. §H-TENANT.
 */
export function agreedPlaces(
  ctx: WorkspaceContext,
  order: { blanketId: string | null; locationId: string | null; deliverToKind: string | null },
  lines: readonly { blanketLineId?: string | null; locationId?: string | null }[],
): (AgreedPlace | null)[] {
  if (order.blanketId === null || order.deliverToKind === 'customer') return lines.map(() => null);
  const agreed = new Map(
    (ctx.store.db.prepare('SELECT id, location_id FROM po_line WHERE workspace_id = ? AND po_id = ?').all(ctx.workspaceId, order.blanketId) as { id: string; location_id: string | null }[]).map((l) => [l.id, placeOf(l)]),
  );
  return lines.map((l) => {
    const place = agreed.get(l.blanketLineId ?? '') ?? null;
    if (place === null) return null;
    const goesTo = placeOf({ location_id: l.locationId }) ?? placeOf({ location_id: order.locationId });
    return { agreedLocationId: place, agreedLocationName: placeName(ctx, place), agreedPlaceDiffers: goesTo === null ? null : goesTo !== place };
  });
}

function placeRow(ctx: WorkspaceContext, locationId: string): PlaceRow | undefined {
  return ctx.store.db
    .prepare(
      `SELECT l.name, w.name AS warehouse, w.address_line1, w.address_line2, w.postal_code, w.city, w.country_code
         FROM stock_location l LEFT JOIN warehouse w ON w.workspace_id = l.workspace_id AND w.id = l.warehouse_id
        WHERE l.workspace_id = ? AND l.id = ?`,
    )
    .get(ctx.workspaceId, locationId) as PlaceRow | undefined;
}

export function placeName(ctx: WorkspaceContext, locationId: string | null): string | null {
  return locationId === null ? null : (placeRow(ctx, locationId)?.name ?? null);
}

/** The place as the paper prints it: its warehouse and address where it has one, else its name. */
export function placeAddress(ctx: WorkspaceContext, locationId: string): string[] {
  const p = placeRow(ctx, locationId);
  if (p === undefined) return [];
  const names = p.warehouse !== null && p.warehouse !== p.name ? [p.warehouse, p.name] : [p.name];
  const city = [p.postal_code, p.city].filter((x) => x !== null && x !== '').join(' ');
  const country = p.country_code !== null && p.country_code !== 'CH' ? p.country_code : null;
  return [...names, p.address_line1, p.address_line2, city, country].filter((x): x is string => typeof x === 'string' && x !== '');
}
