/**
 * J01 US-J01.20: `sales_order_reserve_lots`, the act that names the lots an order line gets.
 *
 * The list replaces the named lots of the line, an empty one releases them. Quantities are main units still to come: what
 * left already counts on top of them (`target_qty`). A new name is judged against the full open asks of every other line,
 * short ones too, so a lot that is short today is not promised a second time.
 *
 * Judged and written under one write lock. A refusal is thrown (`LotAbort`), so it is never remembered under the key.
 * §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { LotAbort, lotWrite } from '../inventory/tracking.js';
import { readAsks, shippedFrom, writeTarget } from '../inventory/lotReservationRows.js';
import type { LotShare } from '../inventory/lotShares.js';
import { getSetting } from '../settings/settings.js';
import { LOT_RESERVATION_SETTING, lotGoods, lotReservationMode, lotSharing, lotState, linesInTurn, RESERVATION_SETTING } from '../stock/itemStock.js';
import { lotsOfLine, namedByPersons, whoHolds } from '../stock/lotAsks.js';
import { bookToday } from '../time/day.js';
import { daysBetween, daysNeeded, tooShort } from './customerDaysLeft.js';
import { readOrder, retakeBacklogs } from './salesOrders.js';

const VERB = 'sales_order_reserve_lots';

export interface ReserveLotsInput {
  soLineId?: unknown;
  lots?: unknown;
  idempotencyKey?: unknown;
}

export function reserveLots(ctx: WorkspaceContext, input: ReserveLotsInput): Result {
  const key = input.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  return lotWrite(() =>
    ctx.store.tx(() => ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, VERB) ?? ctx.store.rememberIdempotent(ctx.workspaceId, key, VERB, () => reserveNow(ctx, input))),
  );
}

const refuse = (code: string, facts: Record<string, unknown>): never => {
  throw new LotAbort(err(code, facts));
};

function wantedLots(raw: unknown): Map<string, number> {
  if (!Array.isArray(raw)) return refuse('invalid_input', { field: 'lots' });
  const wanted = new Map<string, number>();
  for (const [index, row] of (raw as unknown[]).entries()) {
    const { lotId, qty } = (row ?? {}) as { lotId?: unknown; qty?: unknown };
    if (typeof lotId !== 'string' || lotId.length === 0) return refuse('invalid_input', { field: `lots[${index}].lotId` });
    if (wanted.has(lotId)) return refuse('invalid_input', { field: `lots[${index}].lotId`, lotId, reason: 'named twice' });
    if (typeof qty !== 'number' || !Number.isSafeInteger(qty) || qty <= 0) return refuse('invalid_qty', { field: `lots[${index}].qty`, qty: qty ?? null });
    wanted.set(lotId, qty);
  }
  return wanted;
}

/**
 * Whether a call takes a lot, or some of it, away from a line that a PERSON named for it. An agent proposes such a call
 * (`dialMap.ts`); naming goods that are free, and changing what an agent named, stays direct. A pure read; what is
 * malformed the verb refuses itself.
 */
export function lowersWhatAPersonNamed(ctx: WorkspaceContext, input: Readonly<Record<string, unknown>>): boolean {
  if (typeof input.soLineId !== 'string' || lotReservationMode(ctx) === 'off') return false;
  let wanted: Map<string, number>;
  try {
    wanted = wantedLots(input.lots);
  } catch (e) {
    if (e instanceof LotAbort) return false;
    throw e;
  }
  return [...namedByPersons(ctx, input.soLineId)].some(([lotId, qty]) => (wanted.get(lotId) ?? 0) < qty);
}

function reserveNow(ctx: WorkspaceContext, input: ReserveLotsInput): Result {
  for (const setting of [RESERVATION_SETTING, LOT_RESERVATION_SETTING]) if (getSetting<string>(ctx, setting) === 'off') refuse('setting_off', { setting });
  const { soLineId } = input;
  if (typeof soLineId !== 'string' || soLineId.length === 0) return refuse('invalid_input', { field: 'soLineId' });
  const wanted = wantedLots(input.lots);
  const line = ctx.store.db
    .prepare(
      `SELECT l.sales_order_id AS salesOrderId, l.item_id AS itemId, i.tracking_mode AS mode
         FROM so_line l LEFT JOIN item i ON i.workspace_id = l.workspace_id AND i.id = l.item_id WHERE l.workspace_id = ? AND l.id = ?`,
    )
    .get(ctx.workspaceId, soLineId) as { salesOrderId: string; itemId: string | null; mode: string | null } | undefined;
  const order = line === undefined ? undefined : readOrder(ctx, line.salesOrderId);
  if (line === undefined || order === undefined) return refuse('not_found', { soLineId });
  if (order.status === 'draft' || order.status === 'cancelled') refuse('invalid_transition', { from: order.status, to: 'lots_reserved', salesOrderId: order.id });
  const { itemId } = line;
  if (itemId === null || (line.mode !== 'lot' && line.mode !== 'lot_and_serial')) return refuse('tracking_not_applicable', { soLineId, itemId });

  const today = bookToday(ctx);
  const own = linesInTurn(ctx, itemId).find((l) => l.soLineId === soLineId);
  const [takable, step, day] = [own?.takable ?? 0, own?.step ?? 1, own === undefined || own.day < today ? today : own.day];
  const asks = readAsks(ctx, { itemId });
  const goods = new Map(lotGoods(ctx, itemId, today).map((l) => [l.lotId, l]));
  const needed = daysNeeded(ctx, order.contact_id)(itemId);
  const before = lotSharing(ctx, itemId, { today });
  const warnings: Record<string, unknown>[] = [];
  const readLot = ctx.store.db.prepare('SELECT item_id AS itemId, number, status, substr(expiry_date, 1, 10) AS expiry FROM lot WHERE workspace_id = ? AND id = ?');
  let total = 0;
  for (const [lotId, qty] of wanted) {
    const lot = readLot.get(ctx.workspaceId, lotId) as { itemId: string; number: string; status: string; expiry: string | null } | undefined;
    if (lot === undefined) return refuse('not_found', { lotId });
    if (lot.itemId !== itemId) refuse('lot_item_mismatch', { lotId, itemId });
    const reason = lotState(lot.status, lot.expiry, today);
    if (reason !== null) refuse('lot_not_free', { lotId, number: lot.number, reason });
    if (qty % step !== 0) refuse('unit_conversion_inexact', { soLineId, lotId, qty, step, reason: 'the quantity is no whole number of the unit of the order line' });
    total += qty;
    const facts = { lotId, number: lot.number, expiry: lot.expiry, day };
    if (lot.expiry !== null && lot.expiry < day) warnings.push({ code: 'expires_before_due', ...facts });
    else if (tooShort(lot.expiry, day, needed)) warnings.push({ code: 'lot_too_short', ...facts, daysLeft: daysBetween(day, lot.expiry as string), daysNeeded: needed });
  }
  if (total > takable) refuse('more_than_open', { soLineId, qty: total, open: takable });
  for (const [lotId, qty] of wanted) {
    const others = asks.filter((a) => a.lotId === lotId && a.soLineId !== soLineId && a.ask > 0);
    const free = Math.max(0, (goods.get(lotId)?.goods ?? 0) - others.reduce((n, a) => n + a.ask, 0));
    if (qty > free) {
      const held = others.length === 0 ? {} : whoHolds(ctx, before, others.map((a) => ({ soLineId: a.soLineId, qty: a.ask })));
      refuse('insufficient_stock', { lotId, itemId, available: free, required: qty, ...held });
    }
  }

  for (const a of asks) {
    if (a.soLineId === soLineId && !wanted.has(a.lotId) && a.ask > 0) writeTarget(ctx, { ...a, target: a.shipped, cause: 'person', causeRef: null });
  }
  for (const [lotId, qty] of wanted) {
    const shipped = asks.find((a) => a.soLineId === soLineId && a.lotId === lotId)?.shipped ?? shippedFrom(ctx, soLineId, lotId);
    writeTarget(ctx, { soLineId, salesOrderId: order.id, lotId, target: shipped + qty, cause: 'person', causeRef: null });
  }
  retakeBacklogs(ctx, [itemId]);

  const after = lotSharing(ctx, itemId, { today });
  const lost = lostCover(before.shares, after.shares, soLineId);
  if (lost.length > 0) warnings.push({ code: 'displaces_planned', qty: lost.reduce((n, l) => n + l.qty, 0), ...whoHolds(ctx, after, lost) });
  const { lots, withoutLot } = lotsOfLine(after, { soLineId, qty: own?.qty ?? 0 });
  const sum = (from: 'named' | 'planned'): number => lots.reduce((n, l) => n + (l.from === from ? l.qty : 0), 0);
  return ok({
    line: { soLineId, salesOrderId: order.id, itemId, need: own?.qty ?? 0, named: sum('named'), planned: sum('planned'), withoutLot, lots },
    ...(warnings.length > 0 ? { warnings } : {}),
  });
}

/** The other lines that have less goods in lots than before. One whose planned share only moved to another lot lost nothing. */
function lostCover(before: readonly LotShare[], after: readonly LotShare[], except: string): { soLineId: string; qty: number }[] {
  const of = (shares: readonly LotShare[]): Map<string, number> => shares.reduce((m, s) => m.set(s.soLineId, (m.get(s.soLineId) ?? 0) + s.named + s.planned), new Map<string, number>());
  const now = of(after);
  return [...of(before)].map(([soLineId, qty]) => ({ soLineId, qty: qty - (now.get(soLineId) ?? 0) })).filter((l) => l.qty > 0 && l.soLineId !== except);
}
