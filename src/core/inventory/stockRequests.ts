/**
 * J02 US-J02.7 (row stock-ask): a branch asks another place for goods, and the other place sends them.
 *
 *  - `stock_request_save` writes what is asked for, new or changed.
 *  - `stock_request_send` moves the goods, each through `inventoryTransfer`, the one transfer there is, or takes them back.
 *  - `stock_request_close` ends a request that will not be sent (any further), or opens it again.
 *  - `stock_request_list` says per line what was asked, sent and is open.
 *
 * `stock.requests` is off by default. A request moves, reserves and books nothing. What was sent is counted from the
 * movements that name the line, never stored, so nothing is sent twice and a send that is taken back is open again. Where
 * goods go back to is read from the same movements: the place that is asked may change after a send, where they came from
 * may not. No value changes: a transfer inside one company carries none. §H-TENANT on every query; a refusal writes nothing
 * and is never remembered under the key.
 */
import type { WorkspaceContext } from '../context.js';
import { judgePostedCancel } from '../automation/cancelPostedFire.js';
import { cancelRefused } from '../access/secondPerson.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { bookThisYear, bookToday, isCalendarDay } from '../time/day.js';
import { auditedReason, nextNumber, SalesOrderAbort } from '../sales/salesOrders.js';
import { guardLocationInbound, inventoryTransfer } from './movement.js';

export const REQUESTS_SETTING = 'stock.requests';
/** What a movement names as its source (`stock_movement.ref_kind`), with the line as its id. */
export const STOCK_REQUEST_LINE_REF = 'stock_request_line';
const MOST_LINES = 200;
const MOST_NOTES = 2000;

interface RequestRow {
  id: string;
  number: string;
  to_location_id: string;
  from_location_id: string | null;
  wanted_on: string | null;
  notes: string | null;
  created_at: string;
  created_by: string | null;
  closed_at: string | null;
  closed_by: string | null;
  closed_reason: string | null;
}
interface RequestLineRow {
  id: string;
  item_id: string;
  qty: number;
  sort: number;
}

const asKey = (key: unknown): key is string => typeof key === 'string' && key.length > 0;
const total = (parts: readonly { qty: number }[]): number => parts.reduce((n, p) => n + p.qty, 0);
const asQty = (qty: unknown): qty is number => typeof qty === 'number' && Number.isSafeInteger(qty) && qty > 0;
const settingOff = (ctx: WorkspaceContext): Result | null => (getSetting<string>(ctx, REQUESTS_SETTING) === 'on' ? null : err('setting_off', { setting: REQUESTS_SETTING }));

const readRequest = (ctx: WorkspaceContext, id: unknown): RequestRow | undefined =>
  typeof id !== 'string' ? undefined : (ctx.store.db.prepare('SELECT * FROM stock_request WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as RequestRow | undefined);

const readLines = (ctx: WorkspaceContext, requestId: string): RequestLineRow[] =>
  ctx.store.db.prepare('SELECT id, item_id, qty, sort FROM stock_request_line WHERE workspace_id = ? AND request_id = ? ORDER BY sort').all(ctx.workspaceId, requestId) as RequestLineRow[];

/** What arrived at the asking place for a line and is still there on its account: what was taken back counts against it. */
const sentOf = (ctx: WorkspaceContext, request: RequestRow, line: RequestLineRow): number =>
  ctx.store.db
    .prepare('SELECT COALESCE(SUM(qty), 0) FROM stock_movement WHERE workspace_id = ? AND ref_kind = ? AND ref_id = ? AND item_id = ? AND location_id = ?')
    .pluck()
    .get(ctx.workspaceId, STOCK_REQUEST_LINE_REF, line.id, line.item_id, request.to_location_id) as number;

interface Origin {
  locationId: string;
  lotId: string | null;
  serialId: string | null;
  qty: number;
}

/** Where the goods of a line came from, less what went back there already, the last sent first. */
const originsOf = (ctx: WorkspaceContext, request: RequestRow, lineId: string, itemId: string): Origin[] =>
  ctx.store.db
    .prepare(
      `SELECT location_id AS locationId, lot_id AS lotId, serial_id AS serialId, -SUM(qty) AS qty FROM stock_movement
        WHERE workspace_id = ? AND ref_kind = ? AND ref_id = ? AND item_id = ? AND location_id <> ?
        GROUP BY location_id, lot_id, serial_id HAVING SUM(qty) < 0 ORDER BY MAX(CASE WHEN qty < 0 THEN rowid END) DESC`,
    )
    .all(ctx.workspaceId, STOCK_REQUEST_LINE_REF, lineId, itemId, request.to_location_id) as Origin[];

/** What a send or a take back without lines or quantities rests on, to compare by (`vorschlagPin.ts`). */
export function stockRequestStanding(ctx: WorkspaceContext, requestId: string): unknown[] {
  const request = readRequest(ctx, requestId);
  if (request === undefined) return [];
  return readLines(ctx, request.id).map((l) => [l.id, l.qty, sentOf(ctx, request, l), originsOf(ctx, request, l.id, l.item_id)]);
}

const nameOf = (ctx: WorkspaceContext, table: 'stock_location' | 'item', id: string | null): string | null =>
  id === null ? null : ((ctx.store.db.prepare(`SELECT name FROM ${table} WHERE workspace_id = ? AND id = ?`).pluck().get(ctx.workspaceId, id) as string | null | undefined) ?? null);

function head(ctx: WorkspaceContext, r: RequestRow, lines: readonly { sent: number; open: number }[]): Record<string, unknown> {
  const allSent = lines.every((l) => l.open === 0);
  return {
    id: r.id,
    number: r.number,
    status: r.closed_at !== null ? 'closed' : allSent ? 'sent' : lines.some((l) => l.sent > 0) ? 'part_sent' : 'open',
    toLocationId: r.to_location_id,
    toLocationName: nameOf(ctx, 'stock_location', r.to_location_id),
    fromLocationId: r.from_location_id,
    fromLocationName: nameOf(ctx, 'stock_location', r.from_location_id),
    wantedOn: r.wanted_on,
    notes: r.notes,
    createdAt: r.created_at,
    createdBy: r.created_by,
    closedAt: r.closed_at,
    closedBy: r.closed_by,
    closedReason: r.closed_reason,
  };
}

function lineViews(ctx: WorkspaceContext, r: RequestRow) {
  return readLines(ctx, r.id).map((l) => {
    const sent = sentOf(ctx, r, l);
    return { id: l.id, itemId: l.item_id, itemName: nameOf(ctx, 'item', l.item_id), qty: l.qty, sent, open: Math.max(0, l.qty - Math.max(0, sent)) };
  });
}

function requestView(ctx: WorkspaceContext, id: string): Record<string, unknown> {
  const r = readRequest(ctx, id) as RequestRow;
  const lines = lineViews(ctx, r);
  return { request: head(ctx, r, lines), lines };
}

/** One write: judged and written in one transaction, only the write remembered, a refusal on the way rolled back whole. */
function act(ctx: WorkspaceContext, verb: string, key: unknown, body: (write: (run: () => Result) => Result) => Result): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  const off = settingOff(ctx);
  if (off !== null) return off;
  if (!asKey(key)) return err('invalid_input', { field: 'idempotencyKey' });
  try {
    return ctx.store.tx(() => {
      const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, verb);
      return replay ?? body((run) => ctx.store.rememberIdempotent(ctx.workspaceId, key, verb, run));
    });
  } catch (e) {
    if (e instanceof SalesOrderAbort) return e.result;
    throw e;
  }
}

const audit = (ctx: WorkspaceContext, id: string, action: string): void => ctx.audit.record({ entityKind: 'stock_request', entityId: id, action, actor: ctx.actor, at: ctx.clock.now() });

/** A place of this book, or the refusal that names the field. */
function placeOf(ctx: WorkspaceContext, field: string, id: unknown): Result | null {
  if (typeof id !== 'string' || id.length === 0) return err('invalid_input', { field });
  return ctx.store.db.prepare('SELECT 1 FROM stock_location WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) === undefined ? err('not_found', { locationId: id }) : null;
}

export interface SaveStockRequestInput {
  requestId?: unknown;
  toLocationId?: unknown;
  fromLocationId?: unknown;
  wantedOn?: unknown;
  notes?: unknown;
  lines?: unknown;
  idempotencyKey?: unknown;
}

export function saveStockRequest(ctx: WorkspaceContext, input: SaveStockRequestInput): Result {
  return act(ctx, 'stock_request_save', input.idempotencyKey, (write) => {
    const old = input.requestId === undefined ? undefined : readRequest(ctx, input.requestId);
    if (input.requestId !== undefined && old === undefined) return err('not_found', { requestId: input.requestId });
    if (old !== undefined && old.closed_at !== null) return err('invalid_transition', { from: 'closed', to: 'changed', requestId: old.id });

    // A field left out stays as it is; null empties one that may be empty.
    const toId = input.toLocationId === undefined && old !== undefined ? old.to_location_id : input.toLocationId;
    const fromId = input.fromLocationId === undefined ? (old?.from_location_id ?? null) : input.fromLocationId;
    const wantedOn = input.wantedOn === undefined ? (old?.wanted_on ?? null) : input.wantedOn;
    const noted = input.notes === undefined ? (old?.notes ?? null) : input.notes;
    const noPlace = placeOf(ctx, 'toLocationId', toId) ?? (fromId === null ? null : placeOf(ctx, 'fromLocationId', fromId));
    if (noPlace !== null) return noPlace;
    if (toId === fromId) return err('invalid_input', { field: 'fromLocationId', reason: 'same_location' });
    if (old === undefined || toId !== old.to_location_id) {
      const archived = guardLocationInbound(ctx, toId as string);
      if (archived !== undefined) return archived;
    }
    if (wantedOn !== null && (typeof wantedOn !== 'string' || !isCalendarDay(wantedOn))) return err('invalid_input', { field: 'wantedOn', reason: 'a day as YYYY-MM-DD' });
    if (noted !== null && (typeof noted !== 'string' || noted.length > MOST_NOTES)) return err('invalid_input', { field: 'notes', maxLength: MOST_NOTES });
    const notes = typeof noted === 'string' && noted.trim() !== '' ? noted.trim() : null;

    const before = old === undefined ? [] : readLines(ctx, old.id);
    const sent = new Map(old === undefined ? [] : before.map((l) => [l.id, sentOf(ctx, old, l)]));
    const anySent = [...sent.values()].some((n) => n !== 0);
    // What was sent lies at the place that asked.
    if (old !== undefined && anySent && toId !== old.to_location_id) return err('stock_request_sent', { requestId: old.id, field: 'toLocationId' });

    if (input.lines === undefined && old === undefined) return err('invalid_input', { field: 'lines' });
    const lines: { id: string | null; itemId: string; qty: number }[] = [];
    if (input.lines === undefined) lines.push(...before.map((l) => ({ id: l.id, itemId: l.item_id, qty: l.qty })));
    else {
      if (!Array.isArray(input.lines) || input.lines.length === 0 || input.lines.length > MOST_LINES) return err('invalid_input', { field: 'lines', max: MOST_LINES });
      const seen = new Set<string>();
      for (const [index, raw] of (input.lines as unknown[]).entries()) {
        if (raw === null || typeof raw !== 'object') return err('invalid_input', { field: 'lines', index });
        const asked = raw as { id?: unknown; itemId?: unknown; qty?: unknown };
        const kept = asked.id === undefined || asked.id === null ? undefined : before.find((l) => l.id === asked.id);
        if (asked.id !== undefined && asked.id !== null && kept === undefined) return err('not_found', { requestLineId: asked.id });
        if (kept !== undefined && seen.has(kept.id)) return err('invalid_input', { field: 'lines', index, reason: 'the same line twice' });
        if (kept !== undefined) seen.add(kept.id);
        const itemId = asked.itemId === undefined && kept !== undefined ? kept.item_id : asked.itemId;
        const item = typeof itemId !== 'string' ? undefined : (ctx.store.db.prepare('SELECT id, track_stock AS stocked FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as { id: string; stocked: number } | undefined);
        if (item === undefined) return err('not_found', { itemId: itemId ?? null, index });
        if (item.stocked !== 1) return err('item_not_stockable', { itemId: item.id, index });
        const qty = asked.qty === undefined && kept !== undefined ? kept.qty : asked.qty;
        if (!asQty(qty)) return err('invalid_qty', { qty: qty ?? null, index });
        const gone = kept === undefined ? 0 : (sent.get(kept.id) as number);
        if (gone > 0 && (item.id !== kept?.item_id || qty < gone)) return err('stock_request_sent', { requestLineId: kept?.id, sent: gone, index });
        lines.push({ id: kept?.id ?? null, itemId: item.id, qty });
      }
      const dropped = before.find((l) => !seen.has(l.id) && sent.get(l.id) !== 0);
      if (dropped !== undefined) return err('stock_request_sent', { requestLineId: dropped.id, sent: sent.get(dropped.id) });
    }

    return write(() => {
      const { db } = ctx.store;
      const now = ctx.clock.now();
      const id = old?.id ?? ctx.ids.next('srq');
      if (old === undefined) {
        db.prepare('INSERT INTO stock_request (id, workspace_id, number, to_location_id, from_location_id, wanted_on, notes, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          id, ctx.workspaceId, nextNumber(ctx, 'stock_request', bookThisYear(ctx, now)), toId, fromId, wantedOn, notes, now, ctx.actor,
        );
      } else {
        db.prepare('UPDATE stock_request SET to_location_id = ?, from_location_id = ?, wanted_on = ?, notes = ? WHERE workspace_id = ? AND id = ?').run(toId, fromId, wantedOn, notes, ctx.workspaceId, id);
      }
      const kept = new Set(lines.map((l) => l.id));
      for (const l of before) if (!kept.has(l.id)) db.prepare('DELETE FROM stock_request_line WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, l.id);
      for (const [sort, l] of lines.entries()) {
        if (l.id === null) db.prepare('INSERT INTO stock_request_line (id, workspace_id, request_id, item_id, qty, sort) VALUES (?, ?, ?, ?, ?, ?)').run(ctx.ids.next('srl'), ctx.workspaceId, id, l.itemId, l.qty, sort);
        else db.prepare('UPDATE stock_request_line SET item_id = ?, qty = ?, sort = ? WHERE workspace_id = ? AND id = ?').run(l.itemId, l.qty, sort, ctx.workspaceId, l.id);
      }
      audit(ctx, id, old === undefined ? 'create' : 'update');
      return ok(requestView(ctx, id));
    });
  });
}

export interface SendStockRequestInput {
  requestId?: unknown;
  fromLocationId?: unknown;
  lines?: unknown;
  takeBack?: unknown;
  effectiveDate?: unknown;
  overrideBlock?: boolean;
  overrideReason?: string;
  idempotencyKey?: unknown;
}

export function sendStockRequest(ctx: WorkspaceContext, input: SendStockRequestInput): Result {
  return act(ctx, 'stock_request_send', input.idempotencyKey, (write) => {
    const request = readRequest(ctx, input.requestId);
    if (request === undefined) return err('not_found', { requestId: input.requestId ?? null });
    if (input.takeBack !== undefined && typeof input.takeBack !== 'boolean') return err('invalid_input', { field: 'takeBack' });
    const back = input.takeBack === true;
    const mayNotCancel = back ? cancelRefused(ctx, true) : null;
    if (mayNotCancel !== null) return mayNotCancel;
    if (request.closed_at !== null && !back) return err('invalid_transition', { from: 'closed', to: 'sent', requestId: request.id });
    const day = input.effectiveDate ?? bookToday(ctx, ctx.clock.now());
    if (typeof day !== 'string' || !isCalendarDay(day)) return err('invalid_input', { field: 'effectiveDate', reason: 'a day as YYYY-MM-DD' });
    const views = lineViews(ctx, request);
    const placeId = input.fromLocationId ?? (back ? null : request.from_location_id);
    if (back && placeId !== null) {
      const noPlace = placeOf(ctx, 'fromLocationId', placeId);
      if (noPlace !== null) return noPlace;
    }
    const cameFrom = new Map(back ? views.map((l) => [l.id, originsOf(ctx, request, l.id, l.itemId).filter((o) => placeId === null || o.locationId === placeId)]) : []);
    const can = new Map(views.map((l) => [l.id, back ? total(cameFrom.get(l.id) ?? []) : l.open]));

    // Without lines: everything that is open, or everything that was sent (from the place, when one is named).
    const asked = input.lines ?? views.filter((l) => (can.get(l.id) as number) > 0).map((l) => ({ requestLineId: l.id }));
    if (!Array.isArray(asked) || asked.length > MOST_LINES) return err('invalid_input', { field: 'lines', max: MOST_LINES });
    if (asked.length === 0) return input.lines === undefined ? err('nothing_open', { requestId: request.id, ...(back && placeId !== null ? { fromLocationId: placeId } : {}) }) : err('invalid_input', { field: 'lines', reason: 'required' });
    const moves: { line: (typeof views)[number]; from: string; to: string; qty: number; lotId: string | null; serialId: string | null }[] = [];
    for (const [index, raw] of (asked as unknown[]).entries()) {
      const l = (raw ?? {}) as { requestLineId?: unknown; qty?: unknown; lotId?: unknown; serialId?: unknown };
      const line = views.find((v) => v.id === l.requestLineId);
      if (line === undefined) return err('not_found', { requestLineId: l.requestLineId ?? null, index });
      if (l.lotId !== undefined && typeof l.lotId !== 'string') return err('invalid_input', { field: 'lotId', index });
      if (l.serialId !== undefined && typeof l.serialId !== 'string') return err('invalid_input', { field: 'serialId', index });
      const { lotId, serialId } = l;
      const origins = (cameFrom.get(line.id) ?? []).filter((o) => o.qty > 0 && (lotId === undefined || o.lotId === lotId) && (serialId === undefined || o.serialId === serialId));
      const free = back ? total(origins) : (can.get(line.id) as number);
      const qty = l.qty === undefined ? free : l.qty;
      if (l.qty !== undefined && !asQty(qty)) return err('invalid_qty', { qty, index });
      // Whoever sends more than was asked raises the request first, so both places see it.
      if (free === 0 || (qty as number) > free) {
        return err('qty_exceeds_open', { requestLineId: line.id, itemId: line.itemId, requested: qty, open: free, index, ...(back && placeId !== null ? { fromLocationId: placeId } : {}) });
      }
      if (!back) {
        can.set(line.id, free - (qty as number));
        moves.push({ line, from: placeId as string, to: request.to_location_id, qty: qty as number, lotId: lotId ?? null, serialId: serialId ?? null });
        continue;
      }
      // A part of several lots or serial numbers: which of them lie in the box is not for TILL to guess.
      if ((qty as number) < free) {
        if (new Set(origins.map((o) => o.serialId)).size > 1) return err('serial_required', { requestLineId: line.id, itemId: line.itemId, index });
        if (new Set(origins.map((o) => o.lotId)).size > 1) return err('lot_required', { requestLineId: line.id, itemId: line.itemId, index });
      }
      let left = qty as number;
      for (const o of origins) {
        const part = Math.min(left, o.qty);
        if (part === 0) break;
        left -= part;
        o.qty -= part;
        moves.push({ line, from: request.to_location_id, to: o.locationId, qty: part, lotId: o.lotId, serialId: o.serialId });
      }
    }
    if (!back) {
      const noPlace = placeOf(ctx, 'fromLocationId', placeId);
      if (noPlace !== null) return noPlace;
    } else {
      const judged = judgePostedCancel(ctx, 'stock_request_send', { ...input }, { requestId: request.id });
      if (judged !== null) return judged;
    }

    return write(() => {
      const transfers: unknown[] = [];
      const warnings: unknown[] = [];
      for (const { line, from, to, qty, lotId, serialId } of moves) {
        const res = ctx.store.innerWrite('stock_request_send', () => inventoryTransfer(ctx, {
          itemId: line.itemId,
          fromLocationId: from,
          toLocationId: to,
          qty,
          effectiveDate: day,
          lotId,
          serialId,
          sourceDocumentType: STOCK_REQUEST_LINE_REF,
          sourceDocumentId: line.id,
          description: request.number,
          ...(input.overrideBlock === undefined ? {} : { overrideBlock: input.overrideBlock }),
          ...(input.overrideReason === undefined ? {} : { overrideReason: input.overrideReason }),
          idempotencyKey: `stock-request-${ctx.ids.next('srm')}`,
        }));
        // All or nothing: a line the shelf cannot serve takes the ones before it back.
        if (!res.ok) throw new SalesOrderAbort(err(res.error, { ...res, requestLineId: line.id }));
        const { warnings: said, ...pair } = res as unknown as { warnings?: unknown[]; transferGroupId: string };
        transfers.push({ requestLineId: line.id, itemId: line.itemId, qty, fromLocationId: from, toLocationId: to, lotId, serialId, transferGroupId: pair.transferGroupId });
        warnings.push(...(said ?? []));
      }
      audit(ctx, request.id, back ? 'take_back' : 'send');
      return ok({ ...requestView(ctx, request.id), transfers, ...(warnings.length === 0 ? {} : { warnings }) });
    });
  });
}

export function closeStockRequest(ctx: WorkspaceContext, input: { requestId?: unknown; reopen?: unknown; reason?: unknown; idempotencyKey?: unknown }): Result {
  return act(ctx, 'stock_request_close', input.idempotencyKey, (write) => {
    const request = readRequest(ctx, input.requestId);
    if (request === undefined) return err('not_found', { requestId: input.requestId ?? null });
    if (input.reopen !== undefined && typeof input.reopen !== 'boolean') return err('invalid_input', { field: 'reopen' });
    const reopen = input.reopen === true;
    if ((request.closed_at === null) === reopen) return err('invalid_transition', { from: reopen ? 'open' : 'closed', to: reopen ? 'open' : 'closed', requestId: request.id });
    let reason: string | null = null;
    if (input.reason !== undefined && input.reason !== null) {
      const text = auditedReason(input.reason);
      if (typeof text !== 'string') return text;
      reason = text;
    }
    return write(() => {
      ctx.store.db
        .prepare('UPDATE stock_request SET closed_at = ?, closed_by = ?, closed_reason = ? WHERE workspace_id = ? AND id = ?')
        .run(reopen ? null : ctx.clock.now(), reopen ? null : ctx.actor, reopen ? null : reason, ctx.workspaceId, request.id);
      audit(ctx, request.id, `${reopen ? 'reopen' : 'close'}${reason === null ? '' : `: ${reason}`}`);
      return ok(requestView(ctx, request.id));
    });
  });
}

export function listStockRequests(ctx: WorkspaceContext, input: { requestId?: unknown; toLocationId?: unknown; fromLocationId?: unknown; open?: unknown } = {}): Result {
  const off = settingOff(ctx);
  if (off !== null) return off;
  if (input.requestId !== undefined) {
    const r = readRequest(ctx, input.requestId);
    return r === undefined ? err('not_found', { requestId: input.requestId }) : ok(requestView(ctx, r.id));
  }
  if (input.open !== undefined && typeof input.open !== 'boolean') return err('invalid_input', { field: 'open' });
  const rows = (ctx.store.db.prepare('SELECT * FROM stock_request WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC').all(ctx.workspaceId) as RequestRow[])
    .filter((r) => input.toLocationId === undefined || r.to_location_id === input.toLocationId)
    // A request that names nobody is one for every place.
    .filter((r) => input.fromLocationId === undefined || r.from_location_id === null || r.from_location_id === input.fromLocationId)
    .map((r) => {
      const lines = lineViews(ctx, r);
      return { ...head(ctx, r, lines), lines: lines.length, openLines: r.closed_at === null ? lines.filter((l) => l.open > 0).length : 0 };
    });
  return ok({ requests: rows.filter((r) => input.open === undefined || (r.openLines > 0) === input.open) });
}
