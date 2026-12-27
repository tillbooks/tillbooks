/**
 * J01 US-J01.14 (row stock-lot): goods of one lot go into another lot of the same item, at the place where they lie.
 *
 * A lot's balance is never a stored figure, so a merge is a movement: a `transfer_out` of the one lot and a `transfer_in` of
 * the other, at the SAME place. Nothing is bought, sold or carried anywhere, so the value and the order in which it is used up
 * stay as they were (`valuation.ts` reads such a pair as a new name for the same goods). Nothing is posted.
 *
 * A merge never makes goods better than they are: not usable for longer, not free when they were held, not worth more or
 * less than a person stated. Each of these is refused, and none can be lifted: the statement itself is changed first, which
 * leaves its own trail. The way back is the same act the other way round, so goods that came out of a lot may go back into
 * it although it lasts longer, as far as they are certainly still there (`stillFrom`). §H-TENANT on every query.
 */
import { lotDay } from './lotDay.js';
import type { WorkspaceContext } from '../context.js';
import { isCalendarDate } from '../instance/dates.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';
import { followMerge } from '../stock/lotAsks.js';
import { LOT_MERGE_REF } from './lotMergeRef.js';
import { writeMovement } from './movement.js';
import { laterStatements, saidAt } from './writedownFacts.js';

/** `off` (default, as before) or `on`. */
export const LOT_MERGE_SETTING = 'stock.lot_merge';
export { LOT_MERGE_REF };
/** SQL: the row is no merge. For a read that asks what left the store: goods under another lot number are still here. */
export const notMerged = (alias: string): string => `COALESCE(${alias}.ref_kind, '') <> '${LOT_MERGE_REF}'`;
const REASON_MAX = 500;

export interface LotMergeInput {
  fromLotId?: unknown;
  toLotId?: unknown;
  locationId?: unknown;
  qty?: unknown;
  reason?: unknown;
  effectiveDate?: unknown;
  idempotencyKey?: unknown;
}

interface LotFacts {
  id: string;
  item_id: string;
  number: string;
  status: string;
  expiry_date: string | null;
  tracking_mode: string;
}

function readLot(ctx: WorkspaceContext, id: unknown): LotFacts | undefined {
  if (typeof id !== 'string') return undefined;
  return ctx.store.db
    .prepare('SELECT l.id, l.item_id, l.number, l.status, l.expiry_date, i.tracking_mode FROM lot l JOIN item i ON i.workspace_id = l.workspace_id AND i.id = l.item_id WHERE l.workspace_id = ? AND l.id = ?')
    .get(ctx.workspaceId, id) as LotFacts | undefined;
}

/** What lies where of a lot, and the day of its last movement there. Without a quantity a merge takes all of it (`vorschlagPin.ts`). */
export function placesOf(ctx: WorkspaceContext, lotId: string): { locationId: string; qty: number; last: string }[] {
  return ctx.store.db
    .prepare('SELECT location_id AS locationId, SUM(qty) AS qty, substr(MAX(moved_at), 1, 10) AS last FROM stock_movement WHERE workspace_id = ? AND lot_id = ? GROUP BY location_id HAVING SUM(qty) > 0 ORDER BY location_id')
    .all(ctx.workspaceId, lotId) as { locationId: string; qty: number; last: string }[];
}

function onHand(ctx: WorkspaceContext, lotId: string): number {
  return (ctx.store.db.prepare('SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement WHERE workspace_id = ? AND lot_id = ?').get(ctx.workspaceId, lotId) as { n: number }).n;
}

/**
 * How many units of `into` at a place are certainly goods that merges brought there from `origin`. Which units leave a shelf is
 * not recorded, so everything that left it since counts against them, a transfer to another place too, and there are never
 * more of them than lay there right after they came. What `into` gave to `origin` itself and got back is its own: below zero.
 */
function stillFrom(ctx: WorkspaceContext, origin: string, into: string, locationId: string): number {
  const rows = ctx.store.db
    .prepare('SELECT qty, ref_kind AS kind, ref_id AS ref FROM stock_movement WHERE workspace_id = ? AND lot_id = ? AND location_id = ? ORDER BY substr(moved_at, 1, 10), rowid')
    .all(ctx.workspaceId, into, locationId) as { qty: number; kind: string | null; ref: string | null }[];
  let there = 0;
  let net = 0;
  for (const m of rows) {
    there += m.qty;
    if (m.kind === LOT_MERGE_REF && m.ref === origin) net = Math.min(net + m.qty, Math.max(0, there));
    else if (m.qty < 0 && net > 0) net = Math.max(0, net + m.qty);
  }
  return Math.max(0, net);
}

/** Everything that speaks against the merge, a pure read. Null when nothing does. */
function against(ctx: WorkspaceContext, from: LotFacts, to: LotFacts, parts: readonly { locationId: string; units: number }[], day: string): Result | null {
  if (from.tracking_mode !== 'lot') return err('lot_merge_not_possible', { reason: 'serial_numbers', itemId: from.item_id });
  if (from.status !== to.status || !['open', 'held', 'expired'].includes(from.status)) return err('lot_merge_not_possible', { reason: 'status', from: from.status, to: to.status });
  // A last day that is none says nothing about which lot lasts longer: a person corrects it first (US-J01.15).
  if (lotDay(from.expiry_date).unreadable || lotDay(to.expiry_date).unreadable) return err('lot_merge_not_possible', { reason: 'day_unreadable', fromExpiryDate: from.expiry_date, toExpiryDate: to.expiry_date });
  // Goods with a last day never move under a later one, or under none.
  const lastsLonger = from.expiry_date !== null && (to.expiry_date === null || to.expiry_date.slice(0, 10) > from.expiry_date.slice(0, 10));
  if (lastsLonger && parts.some((p) => p.units > stillFrom(ctx, to.id, from.id, p.locationId))) {
    const mayGoBack = parts.map(({ locationId }) => ({ locationId, qty: stillFrom(ctx, to.id, from.id, locationId) })).filter((p) => p.qty > 0);
    return err('lot_merge_not_possible', { reason: 'lasts_longer', fromExpiryDate: from.expiry_date, toExpiryDate: to.expiry_date, ...(mayGoBack.length === 0 ? {} : { mayGoBack }) });
  }
  // On any day from the merge on: the value of each such day was stated for the goods as the lots held them.
  const said = [...saidAt(ctx, from.item_id, day), ...laterStatements(ctx, from.item_id, { locationId: null, lotId: null }, day)].find((s) => s.lotId === from.id || s.lotId === to.id);
  if (said !== undefined) return err('lot_merge_not_possible', { reason: 'written_down', lotId: said.lotId, writeDownId: said.id, since: said.since });
  return null;
}

export function lotMerge(ctx: WorkspaceContext, input: LotMergeInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const key = input.idempotencyKey;
  // Read, judged and written under one write lock: two merges at the same moment would each see the goods still there.
  return ctx.store.tx(() => ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'lot_merge') ?? mergeNow(ctx, input, key));
}

function mergeNow(ctx: WorkspaceContext, input: LotMergeInput, key: string): Result {
  if (getSetting<string>(ctx, LOT_MERGE_SETTING) !== 'on') return err('setting_off', { setting: LOT_MERGE_SETTING });
  const from = readLot(ctx, input.fromLotId);
  if (from === undefined) return err('not_found', { field: 'fromLotId', lotId: input.fromLotId ?? null });
  const to = readLot(ctx, input.toLotId);
  if (to === undefined) return err('not_found', { field: 'toLotId', lotId: input.toLotId ?? null });
  if (from.id === to.id) return err('invalid_input', { field: 'toLotId', reason: 'same_lot' });
  if (from.item_id !== to.item_id) return err('invalid_input', { field: 'toLotId', reason: 'other_item' });
  // Optional, as every reason (D204): the rows keep who and when.
  const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
  if ((input.reason ?? null) !== null && (typeof input.reason !== 'string' || (reason ?? '').length > REASON_MAX)) return err('invalid_input', { field: 'reason', maxLength: REASON_MAX });
  const day = input.effectiveDate ?? bookToday(ctx);
  if (typeof day !== 'string' || !isCalendarDate(day)) return err('invalid_input', { field: 'effectiveDate' });
  if (day > bookToday(ctx)) return err('invalid_input', { field: 'effectiveDate', reason: 'in_the_future' });
  const { locationId, qty } = input;
  if (locationId !== undefined && typeof locationId !== 'string') return err('invalid_input', { field: 'locationId' });
  if (qty !== undefined && (typeof qty !== 'number' || !Number.isSafeInteger(qty) || qty <= 0)) return err('invalid_qty', { field: 'qty', qty });
  if (qty !== undefined && locationId === undefined) return err('invalid_input', { field: 'locationId', reason: 'a part of a lot is taken at one place' });
  const places = placesOf(ctx, from.id).filter((p) => locationId === undefined || p.locationId === locationId);
  if (places.length === 0) return err('insufficient_stock', { lotId: from.id, ...(locationId === undefined ? {} : { locationId }), available: 0 });
  const [only] = places;
  if (qty !== undefined && only !== undefined && qty > only.qty) return err('insufficient_stock', { lotId: from.id, locationId: only.locationId, available: only.qty, requested: qty });
  const parts = places.map((p) => ({ locationId: p.locationId, units: (qty as number | undefined) ?? p.qty }));
  const refused = against(ctx, from, to, parts, day);
  if (refused !== null) return refused;
  // Between the day named and today goods of the lot moved: they would have left a lot that no longer held them.
  const moved = places.find((p) => p.last > day);
  if (moved !== undefined) return err('invalid_input', { field: 'effectiveDate', reason: 'before_last_movement', lastMovementOn: moved.last, locationId: moved.locationId });
  const open = ctx.periods.assertOpen(day);
  if (!open.ok) return open;

  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'lot_merge', () => {
    const merged = parts.map(({ locationId: place, units }) => {
      const row = {
        itemId: from.item_id, locationId: place, serialId: null, unitCostMinor: null, costAmountMinor: null, refMovementId: null,
        effectiveDate: day, sourceDocumentType: LOT_MERGE_REF, transferGroupId: ctx.ids.next('xfer'), description: reason,
      };
      // Minted, not derived: a key somebody can guess is a key somebody can take. The merge's own key answers a repeat.
      const out = writeMovement(ctx, { ...row, lotId: from.id, sourceDocumentId: to.id, qty: -units, movementType: 'transfer_out', idempotencyKey: ctx.ids.next('lotmove') });
      const into = writeMovement(ctx, { ...row, lotId: to.id, sourceDocumentId: from.id, qty: units, movementType: 'transfer_in', idempotencyKey: ctx.ids.next('lotmove'), relabelsMovementId: out.id });
      return { locationId: place, qty: units, movementIds: [out.id, into.id] };
    });
    // US-J01.22: the reservations go where the goods went.
    followMerge(ctx, from.item_id, from.id, to.id, merged.reduce((n, m) => n + m.qty, 0), merged[0]?.movementIds[1] as string);
    const lot = (l: LotFacts): Record<string, unknown> => ({ lotId: l.id, number: l.number, onHand: onHand(ctx, l.id) });
    return ok({ merged, from: lot(from), to: lot(to) });
  });
}

/** Goods that went from this lot into others, and from others into it: a recall follows them. */
export function lotMerges(ctx: WorkspaceContext, lotId: string): { direction: 'into' | 'from'; lotId: string; number: string; qty: number; day: string; by: string | null; reason: string | null }[] {
  return ctx.store.db
    .prepare(
      `SELECT CASE WHEN m.qty < 0 THEN 'into' ELSE 'from' END AS direction, l.id AS lotId, l.number, ABS(m.qty) AS qty, substr(m.moved_at, 1, 10) AS day, m.created_by AS by, m.description AS reason
         FROM stock_movement m JOIN lot l ON l.workspace_id = m.workspace_id AND l.id = m.ref_id
        WHERE m.workspace_id = ? AND m.lot_id = ? AND m.ref_kind = '${LOT_MERGE_REF}' ORDER BY m.moved_at, m.rowid`,
    )
    .all(ctx.workspaceId, lotId) as ReturnType<typeof lotMerges>;
}
