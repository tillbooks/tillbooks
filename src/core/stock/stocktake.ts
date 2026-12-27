/**
 * D01 stocktake (Inventur): the OR 958c Abs. 2 Bestandesnachweis. `open` freezes book quantities per
 * item x location at the balance-sheet date; `count` records what was physically counted; `report` is
 * the diff read model (P5); `commit` posts every difference in ONE batch, each minting a
 * `stock_movement` through the SAME movement path (`reason:'adjust'`, `moved_at = frozen_at`,
 * `ref_kind:'stocktake'`) so there is NO new stock path and NO ledger reach. Any financial effect
 * arrives later through J06 `inventory_valuation_post` -> A02 (P3); since K68 `stock_run_valuation`
 * is report-only and posts no journal entry.
 *
 * A committed session is TERMINAL and IMMUTABLE (§H-AUDIT spirit): it is the Bestandesnachweis, and
 * it is what a valuation at `frozen_at` links as its evidence. The committed session is the OP3-kind
 * `stocktake` an operator files as an E00 Inventar via `files_link` (reachable because D01 registers
 * that kind). §H-TENANT on every query; §H-IDEMPOTENT on open, count and commit.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { findItem, findLocation } from './shared.js';
import { insertMovement } from './movements.js';
import { countCommitConflicts, countDayOf, COUNTS_PER_LINE_SETTING } from '../inventory/stocktake.js';
import { guardItemMovement, guardLocationInbound, guardSiteMovement, inboundUnitCost } from '../inventory/movement.js';
import { isGovernedSeat } from '../access/capability.js';
import { isCalendarDate, lastRealDay } from '../instance/dates.js';
import { getSetting } from '../settings/settings.js';
import type { BlockWarningStamp } from '../sales/itemSite.js';

interface SessionRow {
  id: string;
  frozen_at: string;
  location_id: string | null;
  status: string;
  committed_by: string | null;
  inventar_document_id: string | null;
  idempotency_key: string;
  committed_at: string | null;
  created_at: string;
  cancelled_at: string | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
}

interface LineRow {
  id: string;
  item_id: string;
  location_id: string;
  book_qty: number;
  counted_qty: number | null;
  counted_on: string | null;
  moved_qty: number | null;
}

/** Counted less the book on the day of the count: the frozen book plus what moved since (US-J04.11). */
const diffOf = (l: { book_qty: number; moved_qty: number | null }, counted: number): number => counted - l.book_qty - (l.moved_qty ?? 0);

function findSession(ctx: WorkspaceContext, sessionId: unknown): SessionRow | undefined {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined;
  return ctx.store.db
    .prepare(
      'SELECT id, frozen_at, location_id, status, committed_by, inventar_document_id, idempotency_key, committed_at, created_at, cancelled_at, cancelled_by, cancel_reason FROM stocktake_session WHERE workspace_id = ? AND id = ?',
    )
    .get(ctx.workspaceId, sessionId) as SessionRow | undefined;
}

function linesOf(ctx: WorkspaceContext, sessionId: string): (LineRow & { itemName: string; locationName: string })[] {
  return ctx.store.db
    .prepare(
      `SELECT sl.id AS id, sl.item_id AS item_id, sl.location_id AS location_id, sl.book_qty AS book_qty,
              sl.counted_qty AS counted_qty, sl.counted_on AS counted_on, sl.moved_qty AS moved_qty, i.name AS itemName, l.name AS locationName
         FROM stocktake_line sl
         JOIN item i ON i.id = sl.item_id
         JOIN stock_location l ON l.id = sl.location_id
        WHERE sl.workspace_id = ? AND sl.session_id = ?
        ORDER BY i.name, l.name`,
    )
    .all(ctx.workspaceId, sessionId) as (LineRow & { itemName: string; locationName: string })[];
}

function mapSession(row: SessionRow): Record<string, unknown> {
  return {
    id: row.id,
    frozenAt: row.frozen_at,
    locationId: row.location_id,
    status: row.status,
    committedBy: row.committed_by,
    inventarDocumentId: row.inventar_document_id,
    committedAt: row.committed_at,
    ...(row.status === 'cancelled' ? { cancelledAt: row.cancelled_at, cancelledBy: row.cancelled_by, cancelReason: row.cancel_reason } : {}),
  };
}

export interface StocktakeOpenInput {
  frozenAt?: string;
  locationId?: string;
  idempotencyKey?: string;
}

export function stocktakeOpen(ctx: WorkspaceContext, input: StocktakeOpenInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (typeof input.frozenAt !== 'string' || input.frozenAt.length < 10) return err('invalid_input', { field: 'frozenAt' });
  const frozenAt = input.frozenAt.slice(0, 10);
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  if (input.locationId !== undefined && findLocation(ctx, input.locationId) === undefined) {
    return err('not_found', { locationId: input.locationId });
  }

  // §H-IDEMPOTENT: a replay returns the original session and its frozen lines.
  const existing = ctx.store.db
    .prepare('SELECT id FROM stocktake_session WHERE workspace_id = ? AND idempotency_key = ?')
    .get(ctx.workspaceId, input.idempotencyKey) as { id: string } | undefined;
  if (existing !== undefined) {
    const row = findSession(ctx, existing.id) as SessionRow;
    return ok({ session: mapSession(row), lines: linesOf(ctx, existing.id) });
  }
  if (!isCalendarDate(frozenAt)) return err('invalid_input', { field: 'frozenAt' });

  // US-J04.9: this session takes one figure per line, so it is no way past a company that counts each line more than once.
  const companyCounts = getSetting<number>(ctx, COUNTS_PER_LINE_SETTING);
  if (companyCounts > 1) return err('one_count_only', { companyCounts, setting: COUNTS_PER_LINE_SETTING, use: 'inventory_stocktake_create' });

  // Freeze the book qty of every item x location that has moved as of frozen_at (optionally one
  // location). Book qty IS the on-hand read model captured at this instant (P5).
  const params: unknown[] = [ctx.workspaceId, frozenAt];
  let locClause = '';
  if (typeof input.locationId === 'string' && input.locationId.length > 0) {
    locClause = 'AND m.location_id = ?';
    params.push(input.locationId);
  }
  // Critic B1 (24.11.2026): an archived location is not frozen (nothing may be booked into it, and a
  // count surplus would be), and the join keeps the scan inside this workspace's own locations.
  const pairs = ctx.store.db
    .prepare(
      `SELECT m.item_id AS itemId, m.location_id AS locationId, COALESCE(SUM(m.qty), 0) AS bookQty
         FROM stock_movement m
         JOIN stock_location l ON l.workspace_id = m.workspace_id AND l.id = m.location_id
        WHERE m.workspace_id = ? AND m.moved_at <= ? AND l.archived = 0 ${locClause}
        GROUP BY m.item_id, m.location_id
        ORDER BY m.item_id, m.location_id`,
    )
    .all(...params) as { itemId: string; locationId: string; bookQty: number }[];

  // Critic B1, re-critic round 2: a D01 session counts quantity per item x location and cannot name a
  // lot or a serial. A lot or serial item is LEFT OUT of the session (one such item must not refuse a
  // whole location's count) and reported in `skippedItems` with J02's code (lot_required,
  // serial_required) and a `stocktake_items_skipped` warning: it is counted in the J04 stocktake, which
  // counts per lot and serial. A lot mode set after the open is still refused at the commit.
  const skippedItems: { itemId: string; reason: string }[] = [];
  for (const itemId of [...new Set(pairs.map((p) => p.itemId))]) {
    const refused = guardItemMovement(ctx, itemId, null, null);
    if (refused !== undefined && !refused.ok && (refused.error === 'lot_required' || refused.error === 'serial_required')) {
      skippedItems.push({ itemId, reason: refused.error });
    }
  }
  const skipped = new Set(skippedItems.map((s) => s.itemId));
  const counted = pairs.filter((p) => !skipped.has(p.itemId));
  const skippedReport = skippedItems.length === 0 ? {} : { skippedItems, warnings: ['stocktake_items_skipped'] };

  return ctx.store.tx(() => {
    const sessionId = ctx.ids.next('stktake');
    ctx.store.db
      .prepare(
        `INSERT INTO stocktake_session (id, workspace_id, frozen_at, location_id, status, idempotency_key, created_at)
         VALUES (?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(sessionId, ctx.workspaceId, frozenAt, input.locationId ?? null, input.idempotencyKey, ctx.clock.now());
    const insertLine = ctx.store.db.prepare(
      `INSERT INTO stocktake_line (id, workspace_id, session_id, item_id, location_id, book_qty, counted_qty, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
    );
    for (const p of counted) {
      insertLine.run(ctx.ids.next('stktakeln'), ctx.workspaceId, sessionId, p.itemId, p.locationId, p.bookQty, ctx.clock.now());
    }
    const row = findSession(ctx, sessionId) as SessionRow;
    return ok({ session: mapSession(row), lines: linesOf(ctx, sessionId), ...skippedReport });
  });
}

export interface StocktakeCountInput {
  sessionId?: string;
  itemId?: string;
  locationId?: string;
  countedQty?: number;
  /** US-J04.11: the day the figure was counted; needed only when goods moved since the freeze. */
  countedOn?: string;
  idempotencyKey?: string;
}

export function stocktakeCount(ctx: WorkspaceContext, input: StocktakeCountInput): Result {
  // ONE IMMEDIATE TRANSACTION (critic R2-4). The count writes `counted_qty`, which the commit turns
  // into stock adjustments; as a bare autocommit UPDATE it could wait out a newer TILL's migration lock
  // in the busy handler and then land in the migrated book, where no check saw it. Under `store.tx`
  // the marker is read under the write lock first, and the checks and the write see one snapshot.
  return ctx.store.tx(() => stocktakeCountUnderLock(ctx, input));
}

function stocktakeCountUnderLock(ctx: WorkspaceContext, input: StocktakeCountInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  const session = findSession(ctx, input.sessionId);
  if (session === undefined) return err('not_found', { sessionId: input.sessionId });
  if (session.status !== 'open') return err('stocktake_not_open', { sessionId: session.id, status: session.status });
  if (findItem(ctx, input.itemId) === undefined) return err('not_found', { itemId: input.itemId });
  if (typeof input.countedQty !== 'number' || !Number.isInteger(input.countedQty) || input.countedQty < 0) {
    return err('invalid_input', { field: 'countedQty' });
  }
  const line = ctx.store.db
    .prepare('SELECT id FROM stocktake_line WHERE workspace_id = ? AND session_id = ? AND item_id = ? AND location_id = ?')
    .get(ctx.workspaceId, session.id, input.itemId, input.locationId) as { id: string } | undefined;
  if (line === undefined) return err('not_found', { reason: 'line not in session', itemId: input.itemId, locationId: input.locationId });

  const day = countDayOf(ctx, { itemId: input.itemId as string, locationId: input.locationId as string, lotId: null, serialId: null, byLot: false }, session.frozen_at.slice(0, 10), input.countedOn);
  if ('refusal' in day) return day.refusal;
  ctx.store.db
    .prepare('UPDATE stocktake_line SET counted_qty = ?, counted_on = ?, moved_qty = ? WHERE workspace_id = ? AND id = ?')
    .run(input.countedQty, day.countedOn, day.movedQty, ctx.workspaceId, line.id);
  return ok({ sessionId: session.id, lineId: line.id, countedQty: input.countedQty, countedOn: day.countedOn, movedQty: day.movedQty });
}

/** The diff read model (P5): book vs counted per line, and the uncounted/over/under tallies. */
export function stocktakeReport(ctx: WorkspaceContext, input: { sessionId?: string }): Result {
  const session = findSession(ctx, input.sessionId);
  if (session === undefined) return err('not_found', { sessionId: input.sessionId });
  const lines = linesOf(ctx, session.id).map((l) => ({
    lineId: l.id,
    itemId: l.item_id,
    itemName: l.itemName,
    locationId: l.location_id,
    locationName: l.locationName,
    bookQty: l.book_qty,
    countedQty: l.counted_qty,
    countedOn: l.counted_on,
    movedQty: l.counted_qty === null ? null : (l.moved_qty ?? 0),
    diffQty: l.counted_qty === null ? null : diffOf(l, l.counted_qty),
  }));
  const uncounted = lines.filter((l) => l.countedQty === null).length;
  const over = lines.filter((l) => l.diffQty !== null && l.diffQty > 0).length;
  const under = lines.filter((l) => l.diffQty !== null && l.diffQty < 0).length;
  return ok({ session: mapSession(session), lines, uncounted, over, under });
}

/**
 * D299 rule 1b on a count: a person's per-line ask to book a surplus into a site that refuses it (a `not_kept` or
 * purchase-refused warehouse). The line is named the way `stocktake_count` names it (item x location). The ask goes
 * through the ONE override decision (`decideSiteMovement`: `items.blocks.override`, `override_item_block`, the reason
 * under `by_right_reason`) and is recorded once by the writer when the movement is minted.
 */
export interface StocktakeLineOverride {
  itemId?: string;
  locationId?: string;
  overrideReason?: string | null;
}

export interface StocktakeCommitInput {
  sessionId?: string;
  idempotencyKey?: string;
  /** D299: the lines whose surplus the person books past a refusing site (default none: exactly today). */
  overrides?: StocktakeLineOverride[] | null;
}

/** The per-line override asks of a commit, keyed by item x location; a malformed list or an unknown line is refused. */
function overrideAsks(
  input: StocktakeCommitInput,
  lines: readonly { item_id: string; location_id: string }[],
): { asks: Map<string, { overrideBlock: true; overrideReason: string | null }> } | { refusal: Result } {
  const asks = new Map<string, { overrideBlock: true; overrideReason: string | null }>();
  if (input.overrides === undefined || input.overrides === null) return { asks };
  if (!Array.isArray(input.overrides)) return { refusal: err('invalid_input', { field: 'overrides' }) };
  const known = new Set(lines.map((l) => `${l.item_id}\u0000${l.location_id}`));
  for (const [index, o] of input.overrides.entries()) {
    if (o === null || typeof o !== 'object' || typeof o.itemId !== 'string' || typeof o.locationId !== 'string') {
      return { refusal: err('invalid_input', { field: 'overrides', index }) };
    }
    const key = `${o.itemId}\u0000${o.locationId}`;
    if (!known.has(key)) return { refusal: err('not_found', { field: 'overrides', reason: 'line not in session', itemId: o.itemId, locationId: o.locationId }) };
    asks.set(key, { overrideBlock: true, overrideReason: typeof o.overrideReason === 'string' ? o.overrideReason : null });
  }
  return { asks };
}

export function stocktakeCommit(ctx: WorkspaceContext, input: StocktakeCommitInput): Result {
  // Under the write lock from the first read (as the count is), so a cancel in another process cannot slip in between.
  return ctx.store.tx(() => stocktakeCommitUnderLock(ctx, input));
}

function stocktakeCommitUnderLock(ctx: WorkspaceContext, input: StocktakeCommitInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const session = findSession(ctx, input.sessionId);
  if (session === undefined) return err('not_found', { sessionId: input.sessionId });

  // §H-IDEMPOTENT: a replay returns the original commit result; differences never post twice.
  const cached = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'stocktake_commit');
  if (cached !== undefined) return cached;

  if (session.status !== 'open') return err('stocktake_not_open', { sessionId: session.id, status: session.status });

  const lines = linesOf(ctx, session.id);
  const uncounted = lines.filter((l) => l.counted_qty === null);
  if (uncounted.length > 0) {
    return err('uncounted_lines', { lines: uncounted.map((l) => ({ itemId: l.item_id, locationId: l.location_id })) });
  }

  // D284 dec-6 (fixed, no setting; critic on the governance fix): this count has no approval step, so a difference
  // it books is a person's act. A governed seat may count and commit a count that matches the book; one with any
  // difference waits for a person to commit it (or goes through the inventory stocktake, where a person approves).
  if (isGovernedSeat(ctx.store, ctx.actor)) {
    const differing = lines.filter((l) => diffOf(l, l.counted_qty as number) !== 0);
    if (differing.length > 0) {
      return err('person_only', {
        sessionId: session.id,
        lines: differing.map((l) => ({ itemId: l.item_id, locationId: l.location_id })),
        reason: 'a person commits a count that books a difference; the agent may count it',
      });
    }
  }

  // §H-PERIOD, before any mint: every adjustment is stamped with `frozen_at` (the balance-sheet date),
  // so a sealed year cannot be back-dated into. The committed session IS the Bestandesnachweis, and its
  // movements would alter the filed on-hand as-of the seal. This sits AFTER the idempotency recall (a
  // replay must still return its cached result) and BEFORE the mint block, so a refusal writes ZERO
  // rows. Same guard and structured `period_locked` refusal as the inventory stocktake path (spec §7).
  // An older session can stand on a day that does not exist. Its differences are booked on the last real day before it, which
  // counts the same movements; a text that is not even in the form of a day has none, and the session is cancelled instead.
  const bookedDay = lastRealDay(session.frozen_at.slice(0, 10));
  if (bookedDay === null) return err('invalid_input', { field: 'frozenAt', sessionId: session.id, reason: 'not_a_day' });
  const periodOpen = ctx.periods.assertOpen(bookedDay);
  if (!periodOpen.ok) return periodOpen;

  // lg-cnt-two / lg-cnt-moved: J04's one count-commit guard, so the two engines cannot book one shelf
  // twice and a back-dated movement is not counted again. Before any mint (a refusal writes nothing).
  const conflict = countCommitConflicts(
    ctx,
    { id: session.id, createdAt: session.created_at, freezeAt: session.frozen_at, byLot: false },
    lines.map((l) => ({ lineId: l.id, itemId: l.item_id, locationId: l.location_id, lotId: null, serialId: null, bookQty: l.book_qty, countedOn: l.counted_on, movedQty: l.moved_qty ?? 0 })),
  );
  if (conflict !== undefined) return conflict;

  // Critic B1 (24.11.2026): every line that books runs the movement guards `recordStockMove` runs, ALL
  // of them before the first mint, so a refusal writes nothing: J02's item guard (stockable, no lot or
  // serial item: the tracking mode may have changed since the open), and for a surplus the archived
  // location guard and the one cost snapshot (`inboundUnitCost`: the item's cost price now, or
  // `missing_cost` under stock.missing_cost=refuse). A shrink is outbound and carries no cost.
  const asked = overrideAsks(input, lines);
  if ('refusal' in asked) return asked.refusal;
  const planned: { line: (typeof lines)[number]; diff: number; unitCostMinor: number | null; siteOverride: BlockWarningStamp | null }[] = [];
  // D299 (critic r3 LOW): every line the site rule refuses is collected and named together, so the person sees which
  // lines to recount or override. The commit stays all or nothing (today's behaviour): one refused line books none.
  const siteRefused: { lineId: string; itemId: string; locationId: string; refusal: Result }[] = [];
  for (const l of lines) {
    const diff = diffOf(l, l.counted_qty as number);
    if (diff === 0) continue;
    const itemGuard = guardItemMovement(ctx, l.item_id, null, null);
    if (itemGuard !== undefined) return itemGuard;
    // D00 G3 (D299): the site rule of the count's movement, asked here so a refusal writes nothing (the one writer
    // judges it again). A count down empties a warehouse that no longer keeps the item; a count up there is refused
    // unless the person asked the override for that line (rule 1b, the same chokepoint `stock_move` asks).
    const ask = diff > 0 ? asked.asks.get(`${l.item_id}\u0000${l.location_id}`) ?? {} : {};
    const site = guardSiteMovement(ctx, { itemId: l.item_id, locationId: l.location_id, qty: diff, reversesMovementId: null }, ask);
    if ('refusal' in site) {
      siteRefused.push({ lineId: l.id, itemId: l.item_id, locationId: l.location_id, refusal: site.refusal });
      continue;
    }
    let unitCostMinor: number | null = null;
    if (diff > 0) {
      const archived = guardLocationInbound(ctx, l.location_id);
      if (archived !== undefined) return archived;
      const cost = inboundUnitCost(ctx, l.item_id, null);
      if (!cost.ok) return cost.err;
      unitCostMinor = cost.unitCostMinor;
    }
    planned.push({ line: l, diff, unitCostMinor, siteOverride: site.override });
  }
  if (siteRefused.length > 0) {
    const first = siteRefused[0] as (typeof siteRefused)[number];
    return {
      ...first.refusal,
      sessionId: session.id,
      lineId: first.lineId,
      lines: siteRefused.map((r) => ({
        lineId: r.lineId,
        itemId: r.itemId,
        locationId: r.locationId,
        warehouseId: (r.refusal as { warehouseId?: string }).warehouseId ?? null,
        error: (r.refusal as { error?: string }).error ?? null,
      })),
    } as Result;
  }

  return ctx.store.rememberIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'stocktake_commit', () => {
    const movementIds: string[] = [];
    for (const { line: l, diff, unitCostMinor, siteOverride } of planned) {
      // Minted through the SAME movement path (spec §2 D01.6, §7): no direct insert of business
      // logic, no ledger reach. The adjustment brings on-hand exactly to the counted qty (>= 0), so
      // it can never drive on-hand negative. The guards above ran first.
      const m = insertMovement(ctx, {
        itemId: l.item_id,
        locationId: l.location_id,
        qty: diff,
        reason: 'adjust',
        unitCostMinor,
        movedAt: bookedDay,
        refKind: 'stocktake',
        refId: session.id,
        idempotencyKey: `${input.idempotencyKey}-ln-${l.id}`,
        // D299 rule 1b: the override granted to this line, recorded once by the writer (a replay never reaches it).
        siteOverride,
      });
      movementIds.push(m.id);
    }
    ctx.store.db
      .prepare("UPDATE stocktake_session SET status = 'committed', committed_by = ?, committed_at = ? WHERE workspace_id = ? AND id = ?")
      .run(ctx.actor, ctx.clock.now(), ctx.workspaceId, session.id);

    return ok({
      sessionId: session.id,
      status: 'committed',
      movementsMinted: movementIds.length,
      movementIds,
      // The committed session IS the Bestandesnachweis (OR 958c Abs. 2); file it as an E00 Inventar
      // via files_link on entityKind 'stocktake'.
      bestandesnachweis: session.id,
    });
  });
}

export interface StocktakeCancelInput {
  sessionId?: string;
  reason?: string;
  idempotencyKey?: string;
}

/**
 * Cancel an open Inventur (D334, the D01 twin of `inventory_stocktake_cancel`). No movement was minted, so nothing is
 * taken back: the session and its counted lines stay, marked with who, when and the optional reason. Same right as
 * opening one. A repeat answers the session as it is; a committed Inventur is final.
 */
export function stocktakeCancel(ctx: WorkspaceContext, input: StocktakeCancelInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;
  return ctx.store.tx(() => {
    const session = findSession(ctx, input.sessionId);
    if (session === undefined) return err('not_found', { sessionId: input.sessionId });
    if (session.status !== 'open' && session.status !== 'cancelled') return err('already_committed', { sessionId: session.id });
    if (session.status === 'open') {
      const now = ctx.clock.now();
      ctx.store.db
        .prepare(
          `UPDATE stocktake_session SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, cancel_reason = ?
            WHERE workspace_id = ? AND id = ? AND status = 'open'`,
        )
        .run(now, ctx.actor, reason, ctx.workspaceId, session.id);
      ctx.audit.record({ entityKind: 'stocktake', entityId: session.id, action: 'cancel', actor: ctx.actor, at: now });
    }
    return ok({ session: mapSession(findSession(ctx, session.id) as SessionRow), lines: linesOf(ctx, session.id) });
  });
}
