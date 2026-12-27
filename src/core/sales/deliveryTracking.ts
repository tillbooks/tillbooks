/**
 * D03 US-D03.44 (row lg-use-dn-lot): WHICH lot or serial number a delivery note line takes from the shelf. One question,
 * asked when a note is drafted, for an item that is followed by lot or serial number:
 *
 *  - the call names it (`lotId`, `serialId`): J02's own item guard says whether it belongs to the item;
 *  - the call names none and `delivery_notes.lot_pick` is `ask` (default): refused `lot_required` or `serial_required`, as
 *    before, now with the `choices` that lie at that place, the lot that expires first on top;
 *  - the call names none and the setting is `first_expired`: the same choices are taken from the top until the quantity is
 *    covered, one note line per lot or serial number; what they do not cover is refused `insufficient_stock`, never guessed.
 *
 * A choice is something that may be used today: a lot on hold, expired or archived and a serial number that is scrapped are
 * never offered and never taken by themselves. Naming one is the person's act, and `stock.expired_lot` decides at the issue.
 *
 * US-J01.22: a lot a person named for the order line answers first, under either setting, as far as it reaches. When it lies
 * at another place the note is refused `reserved_lot_elsewhere`, never filled with other goods. Goods named for another line
 * are shown and marked, and nothing takes them by itself.
 *
 * Reads only. §H-TENANT on every query.
 */

import { lotDayReadableSql } from '../inventory/lotDay.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { guardItemMovement } from '../inventory/movement.js';
import { stampedStockMilli, stockInLineUnits } from './itemUnits.js';
import { findLocation } from '../stock/shared.js';
import { lotClaims } from '../stock/lotAsks.js';
import type { LotClaims } from '../stock/lotAsks.js';
import { daysNeeded, shortDatedSoon, tooShort } from './customerDaysLeft.js';
import { lineIsStockTracked, readLines, readOrder, today } from './salesOrders.js';
import type { SoLineRow } from './salesOrders.js';

/** `ask` (default): the call names the lot or serial number. `first_expired`: the note takes what expires first. */
export const LOT_PICK_SETTING = 'delivery_notes.lot_pick';

export interface TrackedChoice {
  lotId: string | null;
  lotNumber: string | null;
  expiry: string | null;
  serialId: string | null;
  serialNumber: string | null;
  /** Whole main units at the place, less what this note already takes. */
  qty: number;
  /** A serial number kept for somebody (`serial.status` = reserved): a person may name it, nothing takes it by itself. */
  reserved: boolean;
  /** US-D03.55: fewer days left than this customer needs; the same holds. Only said where the customer needs any. */
  tooShort?: boolean;
  /** US-J01.22: main units of this lot that are named for the order line; absent when none are. */
  named?: number;
  /** Main units of this lot that are named for other order lines: nothing takes them by itself; absent when none are. */
  namedForOthers?: number;
}

/** A lot named for the line whose goods do not lie here: how much is missing here and where the lot lies. */
export interface NamedElsewhere {
  lotId: string;
  lotNumber: string;
  /** Main units. */
  qty: number;
  places: { locationId: string; name: string; qty: number }[];
}

/** One line a note will carry: a quantity in thousandths of the order line's unit and what it takes from the shelf. */
export interface PickedLine {
  soLineId: string;
  qty: number;
  lotId: string | null;
  serialId: string | null;
}

/** What this note already takes, per lot and serial number, in main units. */
export type TakenStock = Map<string, number>;

const keyOf = (itemId: string, lotId: string | null, serialId: string | null): string => JSON.stringify([itemId, lotId, serialId]);

/** The lots and serial numbers of an item at one place that may be used on a day, the one that expires first on top. */
export function trackedChoices(ctx: WorkspaceContext, itemId: string, locationId: string, day: string, taken: TakenStock = new Map(), needed = 0, shipDay = day): TrackedChoice[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT m.lot_id AS lotId, lot.number AS lotNumber, substr(lot.expiry_date, 1, 10) AS expiry, m.serial_id AS serialId, serial.number AS serialNumber, COALESCE(serial.status = 'reserved', 0) AS reserved, SUM(m.qty) AS qty
         FROM stock_movement m
         LEFT JOIN lot ON lot.workspace_id = m.workspace_id AND lot.id = m.lot_id
         LEFT JOIN serial ON serial.workspace_id = m.workspace_id AND serial.id = m.serial_id
        WHERE m.workspace_id = ? AND m.item_id = ? AND m.location_id = ? AND (m.lot_id IS NOT NULL OR m.serial_id IS NOT NULL)
          AND (lot.id IS NULL OR (lot.status NOT IN ('held', 'expired', 'archived') AND (lot.expiry_date IS NULL OR (substr(lot.expiry_date, 1, 10) >= ? AND ${lotDayReadableSql('lot.expiry_date')}))))
          AND (serial.id IS NULL OR serial.status NOT IN ('scrapped', 'archived'))
        GROUP BY m.lot_id, m.serial_id
       HAVING SUM(m.qty) > 0
        ORDER BY lot.expiry_date IS NULL, substr(lot.expiry_date, 1, 10), lot.number, serial.number, m.lot_id, m.serial_id`,
    )
    .all(ctx.workspaceId, itemId, locationId, day) as (Omit<TrackedChoice, 'reserved'> & { reserved: number })[];
  return rows.map((r) => ({ ...r, reserved: r.reserved === 1, ...(needed > 0 ? { tooShort: tooShort(r.expiry, shipDay, needed) } : {}), qty: r.qty - (taken.get(keyOf(itemId, r.lotId, r.serialId)) ?? 0) })).filter((r) => r.qty > 0);
}

/**
 * How many whole units of the order line `stockUnits` of one lot cover, at most `atMost`, and only a number of them that is
 * whole in the stock unit too: a Karton of 2.5 packs leaves in twos, because half a pack cannot be booked out.
 */
function wholeUnits(soLine: SoLineRow, stockUnits: number, atMost = Number.POSITIVE_INFINITY): number {
  let units = Math.min(atMost, stockInLineUnits(soLine, stockUnits));
  // At most one round of the factor's denominator.
  while (units > 0 && ((stampedStockMilli(soLine, units * 1000) ?? 1) % 1000 !== 0)) units -= 1;
  return units;
}

/** Whether one serial number is less than one unit of the order line (sold in twos): no note can carry half a unit. */
const serialTooSmall = (soLine: SoLineRow): boolean => stockInLineUnits(soLine, 1) === 0;

/** What a person may name and nothing takes by itself: kept for somebody, or not good for long enough at this customer. */
const leftAlone = (c: TrackedChoice): boolean => c.reserved || c.tooShort === true;

/**
 * A quantity of the order line taken from the choices, top first, in WHOLE units of the order line: a lot of 30 pieces
 * covers 2 boxes of 12, and the third box is not opened. `open` is what they do not cover.
 */
export function takeWhole<T extends TrackedChoice>(soLine: SoLineRow, qty: number, choices: readonly T[], leave: (choice: T) => boolean = leftAlone): { taken: { choice: T; qty: number }[]; open: number } {
  const taken: { choice: T; qty: number }[] = [];
  let open = qty;
  for (const choice of choices) {
    if (open <= 0) break;
    const units = leave(choice) ? 0 : wholeUnits(soLine, choice.qty, Math.floor(open / 1000));
    if (units <= 0) continue;
    taken.push({ choice, qty: units * 1000 });
    open -= units * 1000;
  }
  return { taken, open };
}

/**
 * What a line takes by itself: its own named lots first (a person chose them, so also with few days left), then what expires
 * first, without the goods named for other lines. `choices` are what lies where the caller may pick; what is taken is told to
 * `claims`. `elsewhere` are named goods the choices do not hold: the caller neither replaces nor forgets them.
 */
export function takeForLine<T extends TrackedChoice>(
  soLine: SoLineRow,
  qty: number,
  choices: readonly T[],
  claims: LotClaims,
  only: { named?: true; leave?: (choice: T) => boolean } = {},
): { taken: { choice: T; qty: number }[]; open: number; elsewhere: Omit<NamedElsewhere, 'places'>[] } {
  const taken: { choice: T; qty: number }[] = [];
  const used = new Map<T, number>();
  const elsewhere: Omit<NamedElsewhere, 'places'>[] = [];
  let open = qty;
  const take = (choice: T, atMost: number, leave?: (choice: T) => boolean): number => {
    const got = takeWhole(soLine, open, [{ ...choice, qty: Math.min(choice.qty - (used.get(choice) ?? 0), atMost) }], leave).taken[0]?.qty ?? 0;
    if (got === 0) return 0;
    const units = (stampedStockMilli(soLine, got) as number) / 1000;
    used.set(choice, (used.get(choice) ?? 0) + units);
    if (choice.lotId !== null) claims.use(soLine.id, choice.lotId, units);
    const same = taken.find((t) => t.choice === choice);
    if (same === undefined) taken.push({ choice, qty: got });
    else same.qty += got;
    open -= got;
    return units;
  };
  for (const own of claims.own(soLine.id)) {
    if (open <= 0) break;
    const wanted = Math.min(own.qty, (stampedStockMilli(soLine, open) as number) / 1000);
    const here = choices.filter((c) => c.lotId === own.lotId);
    let left = wanted;
    for (const c of here) if (left > 0) left -= take(c, left, (x) => x.reserved);
    // Serial numbers kept for somebody lie here: a person names them, the goods are not elsewhere.
    if (left > 0 && here.reduce((n, c) => n + c.qty, 0) < wanted) elsewhere.push({ lotId: own.lotId, lotNumber: own.lotNumber, qty: left });
  }
  if (only.named === true) return { taken, open, elsewhere };
  // The place of the goods named elsewhere stays open: other goods never fill it.
  const away = Math.min(open, stockInLineUnits(soLine, elsewhere.reduce((n, e) => n + e.qty, 0)) * 1000);
  open -= away;
  for (const c of choices) if (open > 0) take(c, c.lotId === null ? Infinity : claims.free(soLine.id, c.lotId), only.leave);
  return { taken, open: open + away, elsewhere };
}

/** The same as lines of a note. */
const asLines = (soLine: SoLineRow, taken: readonly { choice: TrackedChoice; qty: number }[]): PickedLine[] =>
  taken.map(({ choice, qty }) => ({ soLineId: soLine.id, qty, lotId: choice.lotId, serialId: choice.serialId }));

/** The choices with what is named for the line on top and what is named for others said. */
function marked(choices: readonly TrackedChoice[], claims: LotClaims, soLineId: string): TrackedChoice[] {
  const own = new Map(claims.own(soLineId).map((o) => [o.lotId, o.qty]));
  const out = choices.map((c) => {
    const named = c.lotId === null ? 0 : (own.get(c.lotId) ?? 0);
    const others = c.lotId === null ? 0 : claims.others(soLineId, c.lotId);
    return { ...c, ...(named > 0 ? { named } : {}), ...(others > 0 ? { namedForOthers: others } : {}) };
  });
  return [...out.filter((c) => c.named !== undefined), ...out.filter((c) => c.named === undefined)];
}

/** Where the goods of such lots lie. */
function withPlaces(ctx: WorkspaceContext, lots: readonly Omit<NamedElsewhere, 'places'>[]): NamedElsewhere[] {
  const read = ctx.store.db.prepare(
    `SELECT l.id AS locationId, l.name AS name, SUM(m.qty) AS qty FROM stock_movement m
       JOIN stock_location l ON l.workspace_id = m.workspace_id AND l.id = m.location_id
      WHERE m.workspace_id = ? AND m.lot_id = ? GROUP BY l.id HAVING SUM(m.qty) > 0 ORDER BY l.name, l.id`,
  );
  return lots.map((l) => ({ ...l, places: read.all(ctx.workspaceId, l.lotId) as NamedElsewhere['places'] }));
}

/**
 * US-D03.44, `delivery_note_lots`: for the open lines of an order whose item is followed by lot or serial number, what lies
 * at a place and may leave today, and what the note would take by itself: what expires first. `lineQty` is how much of the
 * ORDER LINE's unit a choice covers, in thousandths. One function for the page, the agent and the note itself. A read.
 */
export function deliveryLots(ctx: WorkspaceContext, input: { salesOrderId?: string; locationId?: string }): Result {
  const order = readOrder(ctx, input.salesOrderId);
  if (order === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
  const location = findLocation(ctx, input.locationId);
  if (location === undefined) return err('not_found', { locationId: input.locationId });
  const day = today(ctx);
  const mode = ctx.store.db.prepare('SELECT tracking_mode AS mode FROM item WHERE workspace_id = ? AND id = ?');
  const taken: TakenStock = new Map();
  const claimsOf = new Map<string, LotClaims>();
  const needed = daysNeeded(ctx, order.contact_id);
  const lines: unknown[] = [];
  const leaving: { soLineId: string; itemId: string; lotId: string | null }[] = [];
  for (const line of readLines(ctx, order.id)) {
    const openQty = line.qty - line.delivered_qty;
    if (openQty <= 0 || !lineIsStockTracked(ctx, line)) continue;
    const trackingMode = (mode.get(ctx.workspaceId, line.item_id) as { mode: string | null } | undefined)?.mode ?? 'none';
    if (trackingMode === 'none') continue;
    const itemId = line.item_id as string;
    const daysAsked = needed(itemId);
    const choices = trackedChoices(ctx, itemId, location.id, day, taken, daysAsked);
    let of = claimsOf.get(itemId);
    if (of === undefined) claimsOf.set(itemId, (of = lotClaims(ctx, itemId)));
    const shown = marked(choices, of, line.id);
    const suggested = takeForLine(line, openQty, choices, of);
    const picked = asLines(line, suggested.taken);
    const awayQty = suggested.elsewhere.reduce((n, e) => n + e.qty, 0);
    for (const l of picked) {
      leaving.push({ soLineId: line.id, itemId, lotId: l.lotId });
      const k = keyOf(itemId, l.lotId, l.serialId);
      taken.set(k, (taken.get(k) ?? 0) + (stampedStockMilli(line, l.qty) as number) / 1000);
    }
    lines.push({
      soLineId: line.id,
      itemId,
      trackingMode,
      openQty,
      ...(daysAsked > 0 ? { daysNeeded: daysAsked } : {}),
      choices: shown.map((c) => ({ ...c, lineQty: wholeUnits(line, c.qty) * 1000 })),
      suggested: picked.map(({ lotId, serialId, qty }) => ({ lotId, serialId, qty })),
      missingQty: suggested.open,
      ...(awayQty > 0 ? { elsewhere: withPlaces(ctx, suggested.elsewhere) } : {}),
    });
  }
  // US-J01.22: a lot named for the line goes even when it is too short-dated for the customer; said here, not first at the issue.
  return ok({ salesOrderId: order.id, locationId: location.id, day, lines, ...shortDatedSoon(ctx, order.contact_id, day, leaving) });
}

/**
 * The note lines one requested quantity becomes. `taken` carries what the lines before it take from the same lots, and is
 * raised by what this one takes. The caller has judged the quantity itself (whole units, not more than is open).
 */
export function pickTracked(
  ctx: WorkspaceContext,
  soLine: SoLineRow,
  asked: { qty: number; lotId?: unknown; serialId?: unknown },
  place: { locationId: string; day: string; position: number; shipDay: string; needed: (itemId: string) => number; claims: (itemId: string) => LotClaims },
  taken: TakenStock,
): Result | { lines: PickedLine[] } {
  const itemId = soLine.item_id as string;
  const at = { position: place.position, soLineId: soLine.id };
  for (const field of ['lotId', 'serialId'] as const) {
    const v = asked[field];
    if (v !== undefined && v !== null && (typeof v !== 'string' || v.length === 0)) return err('invalid_input', { ...at, field });
  }
  const lotId = (asked.lotId as string | null | undefined) ?? null;
  const serialId = (asked.serialId as string | null | undefined) ?? null;
  const guard = guardItemMovement(ctx, itemId, lotId, serialId);
  // An item followed by neither, and none named: the line as asked, judged at the issue as before.
  if (guard === undefined && lotId === null && serialId === null) return { lines: [{ soLineId: soLine.id, qty: asked.qty, lotId, serialId }] };
  if (guard !== undefined && !guard.ok && guard.error !== 'lot_required' && guard.error !== 'serial_required') return { ...guard, ...at } as Result;
  const stockMilli = stampedStockMilli(soLine, asked.qty);
  if (stockMilli === null || stockMilli % 1000 !== 0) return err('unit_conversion_inexact', { ...at, qty: asked.qty, reason: 'the shipped quantity does not convert to whole stock units by the line factor' });
  const need = stockMilli / 1000;
  const claims = place.claims(itemId);
  const take = (lot: string | null, serial: string | null, units: number): void => {
    const k = keyOf(itemId, lot, serial);
    taken.set(k, (taken.get(k) ?? 0) + units);
  };

  if (guard === undefined) {
    if (serialId !== null) {
      if (need !== 1) return err('invalid_qty', { ...at, qty: asked.qty, serialId, reason: 'serial_is_unit_of_one' });
      if ([...taken.keys()].some((k) => (JSON.parse(k) as unknown[])[2] === serialId)) return err('invalid_input', { ...at, field: 'serialId', serialId, reason: 'named twice' });
    }
    take(lotId, serialId, need);
    if (lotId !== null) claims.use(soLine.id, lotId, need);
    return { lines: [{ soLineId: soLine.id, qty: asked.qty, lotId, serialId }] };
  }
  if (guard.ok) return guard;
  if (guard.error === 'serial_required' && serialTooSmall(soLine)) {
    return err('unit_conversion_inexact', { ...at, qty: asked.qty, reason: 'a serial number is one stock unit, less than one unit of this line; order the item in its stock unit' });
  }

  // A named half narrows the choice (a lot of an item that also needs its serial numbers).
  const daysAsked = place.needed(itemId);
  const choices = trackedChoices(ctx, itemId, place.locationId, place.day, taken, daysAsked, place.shipDay).filter((c) => (lotId === null || c.lotId === lotId) && (serialId === null || c.serialId === serialId));
  const shown = marked(choices, claims, soLine.id);
  const byItself = getSetting<string>(ctx, LOT_PICK_SETTING) === 'first_expired';
  const choose = (): Result =>
    err(guard.error, { ...at, itemId, locationId: place.locationId, setting: LOT_PICK_SETTING, ...(daysAsked > 0 ? { daysNeeded: daysAsked } : {}), choices: shown });
  // Under `ask` only a lot a person named for the line answers in place of the call; a serial number is always asked for.
  if (!byItself && (lotId !== null || guard.error === 'serial_required' || choices.some((c) => c.serialId !== null))) return choose();
  // The person who names the lot and leaves the serial number open has said which goods: the issue judges them.
  const { taken: got, open, elsewhere } =
    lotId !== null ? { ...takeWhole(soLine, asked.qty, choices), elsewhere: [] } : takeForLine(soLine, asked.qty, choices, claims, byItself ? {} : { named: true });
  if (open > 0 && elsewhere.length > 0) {
    return err('reserved_lot_elsewhere', { ...at, itemId, locationId: place.locationId, lots: withPlaces(ctx, elsewhere) });
  }
  if (open > 0 && !byItself) return choose();
  const lines = asLines(soLine, got);
  for (const l of lines) {
    const units = (stampedStockMilli(soLine, l.qty) as number) / 1000;
    take(l.lotId, l.serialId, units);
    if (lotId !== null) claims.use(soLine.id, lotId, units);
  }
  if (open > 0) {
    const short = choices.reduce((n, c) => n + (c.tooShort === true ? c.qty : 0), 0);
    const others = shown.reduce((m, c) => (c.namedForOthers === undefined || c.lotId === null ? m : m.set(c.lotId, c.namedForOthers)), new Map<string, number>());
    const kept = [...others.values()].reduce((n, q) => n + q, 0);
    const usable = choices.reduce((n, c) => n + (leftAlone(c) ? 0 : c.qty), 0);
    return err('insufficient_stock', { ...at, itemId, locationId: place.locationId, available: Math.max(0, usable - kept), required: need, ...(short > 0 ? { tooShort: short, daysNeeded: daysAsked } : {}), ...(kept > 0 ? { namedForOthers: kept } : {}) });
  }
  return { lines };
}
