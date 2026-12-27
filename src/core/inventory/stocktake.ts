/**
 * J04, cycle count / stocktake (enhanced). A scoped stocktake session that freezes a book-quantity
 * snapshot from the J02 append-only movement ledger, accepts counts (blind or open), surfaces variance
 * against configurable thresholds, and commits every non-zero variance EXCLUSIVELY as an OP13 / J02
 * movement through `inventoryMove` (movement_type `adjustment`, description `stocktake` | `cycle_count`,
 * ref_kind `stocktake_session`). It owns only its own session / line tables (`cycle_count_session`,
 * `cycle_count_line` in `stocktakeSchema.ts`); it NEVER writes a stock quantity itself, so on-hand
 * stays `SUM(stock_movement.qty)` and §H-STOCK-AUDIT is never broken.
 *
 * THE MONEY-PATH INVARIANTS THIS FILE HOLDS (spec §7, asserted in `test/inventory/stocktake.test.mjs`):
 *  (a) APPEND-ONLY VIA J02: every quantity change is a NEW `inventoryMove` row; a stocktake never
 *      UPDATEs or DELETEs a movement. The session / line tables are mutable through the status machine
 *      while open, but the LEDGER effect is append-only, and a committed session + its `book_qty`
 *      snapshot are frozen by the triggers in `stocktakeSchema.ts`.
 *  (b) IDEMPOTENT ON ROWS: a replay of commit posts NO second movement. Each variance line mints under
 *      a movement key derived from (session, line), so `inventoryMove`'s own (workspace, key) unique
 *      index dedupes it even underneath the commit-level idempotency cache.
 *  (c) §H-TENANT: a foreign workspace's session / line / item / warehouse id is not_found before any
 *      read or mint.
 *  (d) REVERSAL: a committed stocktake is corrected by a COMPENSATING J02 movement (an opposite-sign
 *      `inventory_move` naming the same session), never a destructive edit; the committed session
 *      stays immutable (§H-AUDIT).
 *  (e) SIGN / DIRECTION: variance_qty = counted - book on the day of the count (US-J04.11). A positive variance mints a positive
 *      adjustment (stock found), a negative variance a negative one (shrinkage). The sign flows
 *      straight to `inventoryMove` (the `adjustment` type carries the caller's sign).
 *  (f) PERIOD LOCK: commit into a locked period is refused (`period_locked`); the movement is stamped
 *      with the session's freeze date, so a sealed year cannot be back-dated into.
 *
 * THE PARTIAL-WRITE TRAP (money-path). `ctx.store.tx` COMMITS a `{ok:false}` returned from inside it,
 * so the commit loop THROWS a carrier on any `inventoryMove` rejection to roll the whole transaction
 * back: either every variance movement lands and the session is marked committed, or none does.
 *
 * WHY NEW TABLES (not D01's `stocktake_session`): see `stocktakeSchema.ts`. Legacy D01 committed
 * stocktakes stay queryable through the read-through in `stocktakeList` / `stocktakeGet` (spec §2
 * US-J04.8): J04 never mutates them, it only surfaces them read-only alongside its own sessions.
 */

import { normalizeText } from '../text/normalize.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { inventoryMove, guardSiteMovement } from './movement.js';
import { bookToday } from '../time/day.js';
import { isGovernedSeat } from '../access/capability.js';
import { isCalendarDate, lastRealDay } from '../instance/dates.js';
import { getSetting } from '../settings/settings.js';
import { liftOnce } from '../sales/companyRuleOverride.js';

/** US-J04.9: how many people count each line of a new session. 1 (default) is one figure per line. */
export const COUNTS_PER_LINE_SETTING = 'stock.counts_per_line';
const MOST_COUNTS = 5;

// --- §H-ENUM: the session and line vocabularies, single-sourced and validated at the verb boundary --

export const STOCKTAKE_SESSION_TYPES = ['full', 'cycle'] as const;
export type StocktakeSessionType = (typeof STOCKTAKE_SESSION_TYPES)[number];
const SESSION_TYPE_SET: ReadonlySet<string> = new Set(STOCKTAKE_SESSION_TYPES);

export const STOCKTAKE_SESSION_STATUSES = ['open', 'review', 'committed', 'cancelled'] as const;
export type StocktakeSessionStatus = (typeof STOCKTAKE_SESSION_STATUSES)[number];

export const STOCKTAKE_LINE_STATUSES = ['pending', 'counted', 'review_required', 'approved'] as const;
export type StocktakeLineStatus = (typeof STOCKTAKE_LINE_STATUSES)[number];

// --- row shapes -------------------------------------------------------------------------------------

interface SessionRow {
  id: string;
  type: string;
  status: string;
  freeze_at: string;
  blind_count: number;
  warehouse_id: string | null;
  selection_hash: string | null;
  variance_qty_threshold: number;
  variance_pct_threshold: number;
  notes: string | null;
  total_lines: number;
  counts_per_line: number;
  inventar_document_id: string | null;
  committed_at: string | null;
  committed_by: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  created_by: string | null;
  created_at: string;
}

interface LineRow {
  id: string;
  session_id: string;
  item_id: string;
  location_id: string;
  lot_id: string | null;
  serial_id: string | null;
  book_qty: number;
  counted_qty: number | null;
  status: string;
  counted_at: string | null;
  counted_by: string | null;
  movement_id: string | null;
  counted_on: string | null;
  moved_qty: number | null;
}

const SESSION_COLUMNS = `id, type, status, freeze_at, blind_count, warehouse_id, selection_hash,
  variance_qty_threshold, variance_pct_threshold, notes, total_lines, counts_per_line, inventar_document_id,
  committed_at, committed_by, cancelled_at, cancel_reason, created_by, created_at`;

const LINE_COLUMNS = `id, session_id, item_id, location_id, lot_id, serial_id, book_qty, counted_qty,
  status, counted_at, counted_by, movement_id, counted_on, moved_qty`;

// --- small tenant-scoped reads ----------------------------------------------------------------------

function findSession(ctx: WorkspaceContext, sessionId: unknown): SessionRow | undefined {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined;
  return ctx.store.db
    .prepare(`SELECT ${SESSION_COLUMNS} FROM cycle_count_session WHERE workspace_id = ? AND id = ?`)
    .get(ctx.workspaceId, sessionId) as SessionRow | undefined;
}

function sessionByKey(ctx: WorkspaceContext, key: string): SessionRow | undefined {
  return ctx.store.db
    .prepare(`SELECT ${SESSION_COLUMNS} FROM cycle_count_session WHERE workspace_id = ? AND idempotency_key = ?`)
    .get(ctx.workspaceId, key) as SessionRow | undefined;
}

function linesOf(ctx: WorkspaceContext, sessionId: string): (LineRow & { itemName: string; locationName: string; lotNumber: string | null; serialNumber: string | null })[] {
  return ctx.store.db
    .prepare(
      `SELECT ${LINE_COLUMNS.split(',')
        .map((c) => `l.${c.trim()}`)
        .join(', ')}, i.name AS itemName, loc.name AS locationName,
              lot.number AS lotNumber, serial.number AS serialNumber
         FROM cycle_count_line l
         JOIN item i ON i.id = l.item_id
         JOIN stock_location loc ON loc.id = l.location_id
         LEFT JOIN lot ON lot.workspace_id = l.workspace_id AND lot.id = l.lot_id
         LEFT JOIN serial ON serial.workspace_id = l.workspace_id AND serial.id = l.serial_id
        WHERE l.workspace_id = ? AND l.session_id = ?
        ORDER BY i.name, loc.name, lot.number, serial.number`,
    )
    .all(ctx.workspaceId, sessionId) as (LineRow & { itemName: string; locationName: string; lotNumber: string | null; serialNumber: string | null })[];
}

function itemExists(ctx: WorkspaceContext, id: string): boolean {
  return (
    ctx.store.db.prepare('SELECT 1 AS x FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) !==
    undefined
  );
}

function locationExists(ctx: WorkspaceContext, id: string): boolean {
  return (
    ctx.store.db
      .prepare('SELECT 1 AS x FROM stock_location WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, id) !== undefined
  );
}

function warehouseExists(ctx: WorkspaceContext, id: string): boolean {
  return (
    ctx.store.db.prepare('SELECT 1 AS x FROM warehouse WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) !==
    undefined
  );
}

// --- variance arithmetic (integer whole units; no float) ------------------------------------------------

/**
 * The book on the day the line was counted: the frozen book plus what moved between the two days (US-J04.11). Every
 * difference is taken against this figure, so goods that left after the freeze are not booked out a second time.
 */
function bookOnCountDay(line: { book_qty: number; moved_qty: number | null }): number {
  return line.book_qty + (line.moved_qty ?? 0);
}

/** One shelf of a count: J04 counts a lot and a serial apart (`byLot`), D01 the whole item at the location. */
export interface CountShelf {
  itemId: string;
  locationId: string;
  lotId: string | null;
  serialId: string | null;
  byLot: boolean;
}

/** What moved on a shelf from the freeze day (not counted in) to the day of the count (counted in). Counted before the freeze, the sign turns. */
/** `freeze` is the stored freeze day; `moved_at` is always a day (every caller of the one writer cuts it). */
function movedBetween(ctx: WorkspaceContext, shelf: CountShelf, freeze: string, countedOn: string): number {
  if (freeze === countedOn) return 0;
  const [after, through] = freeze < countedOn ? [freeze, countedOn] : [countedOn, freeze];
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement
        WHERE workspace_id = ? AND item_id = ? AND location_id = ?${shelf.byLot ? ' AND lot_id IS ? AND serial_id IS ?' : ''}
          AND moved_at > ? AND moved_at <= ?`,
    )
    .get(ctx.workspaceId, shelf.itemId, shelf.locationId, ...(shelf.byLot ? [shelf.lotId, shelf.serialId] : []), after, through) as { n: number };
  return freeze < countedOn ? row.n : 0 - row.n;
}

/**
 * US-J04.11: the day a figure was counted and what moved since the freeze. TILL never guesses the day where it matters:
 * a figure entered after goods moved is either the shelf of today or a sheet from the freeze day, and the two book a
 * different stock. Without `countedOn` such a line is refused `count_day_needed`; where nothing moved, it is today.
 */
export function countDayOf(
  ctx: WorkspaceContext,
  shelf: CountShelf,
  freezeAt: string,
  countedOn: unknown,
): { countedOn: string; movedQty: number } | { refusal: Result } {
  const today = bookToday(ctx);
  if (countedOn !== undefined && countedOn !== null) {
    if (!isCalendarDate(countedOn) || countedOn > today) return { refusal: err('invalid_input', { field: 'countedOn', latest: today }) };
    return { countedOn, movedQty: movedBetween(ctx, shelf, freezeAt, countedOn) };
  }
  const movedQty = movedBetween(ctx, shelf, freezeAt, today);
  if (movedQty !== 0) {
    return { refusal: err('count_day_needed', { field: 'countedOn', itemId: shelf.itemId, locationId: shelf.locationId, lotId: shelf.lotId, serialId: shelf.serialId, freezeAt, today }) };
  }
  return { countedOn: today, movedQty };
}

/** variance_qty = counted - book on the day of the count (spec §4). */
function varianceQty(book: number, counted: number): number {
  return counted - book;
}

/**
 * variance_pct as an integer percent (rounded), matching the integer-threshold comparison. book === 0
 * with a non-zero count is treated as 100% (a full surplus over nothing), 0 when both are zero.
 */
function variancePct(book: number, counted: number): number {
  if (book === 0) return counted === 0 ? 0 : 100;
  return Math.round((varianceQty(book, counted) * 100) / book);
}

/** A counted line's status: zero variance auto-approves; a material variance needs review; else counted. */
function classifyLine(session: SessionRow, book: number, counted: number): StocktakeLineStatus {
  const vq = varianceQty(book, counted);
  if (vq === 0) return 'approved';
  const vp = variancePct(book, counted);
  const exceeds = Math.abs(vq) > session.variance_qty_threshold || Math.abs(vp) > session.variance_pct_threshold;
  return exceeds ? 'review_required' : 'counted';
}

// --- projections to the wire shape ------------------------------------------------------------------

function progressOf(lines: LineRow[]): {
  totalLines: number;
  countedLines: number;
  reviewRequiredLines: number;
  approvedLines: number;
  pendingLines: number;
  progressPct: number;
} {
  const total = lines.length;
  const counted = lines.filter((l) => l.counted_qty !== null).length;
  const review = lines.filter((l) => l.status === 'review_required').length;
  const approved = lines.filter((l) => l.status === 'approved').length;
  const pending = lines.filter((l) => l.status === 'pending').length;
  return {
    totalLines: total,
    countedLines: counted,
    reviewRequiredLines: review,
    approvedLines: approved,
    pendingLines: pending,
    progressPct: total === 0 ? 100 : Math.round((counted * 100) / total),
  };
}

function mapSession(row: SessionRow, lines: LineRow[]): Record<string, unknown> {
  const p = progressOf(lines);
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    freezeAt: row.freeze_at,
    blindCount: row.blind_count === 1,
    warehouseId: row.warehouse_id,
    varianceQtyThreshold: row.variance_qty_threshold,
    variancePctThreshold: row.variance_pct_threshold,
    notes: row.notes,
    totalLines: p.totalLines,
    countedLines: p.countedLines,
    reviewRequiredLines: p.reviewRequiredLines,
    approvedLines: p.approvedLines,
    pendingLines: p.pendingLines,
    progressPct: p.progressPct,
    inventarDocumentId: row.inventar_document_id,
    committedAt: row.committed_at,
    committedBy: row.committed_by,
    cancelledAt: row.cancelled_at,
    cancelReason: row.cancel_reason,
    createdBy: row.created_by,
    createdAt: row.created_at,
    ...(row.counts_per_line > 1 ? { countsPerLine: row.counts_per_line } : {}),
  };
}

/**
 * Map a line to the wire shape. `book_qty` is hidden (null) while the session is a blind count and has
 * not yet reached review or commit (spec §2 US-J04.3): the counter must not see book to keep the count
 * honest. Variance is only exposed once book is visible, for the same reason.
 */
function mapLine(row: LineRow & { itemName?: string; locationName?: string; lotNumber?: string | null; serialNumber?: string | null }, hideBook: boolean): Record<string, unknown> {
  const showBook = !hideBook;
  const variance = showBook && row.counted_qty !== null ? varianceQty(bookOnCountDay(row), row.counted_qty) : null;
  const variancePctValue = showBook && row.counted_qty !== null ? variancePct(bookOnCountDay(row), row.counted_qty) : null;
  return {
    id: row.id,
    itemId: row.item_id,
    itemName: row.itemName ?? null,
    locationId: row.location_id,
    locationName: row.locationName ?? null,
    lotId: row.lot_id,
    serialId: row.serial_id,
    // Which of several lots a line is: without it two lines of one item look the same to whoever counts.
    ...(row.lot_id === null ? {} : { lotNumber: row.lotNumber ?? null }),
    ...(row.serial_id === null ? {} : { serialNumber: row.serialNumber ?? null }),
    bookQty: showBook ? row.book_qty : null,
    // What moved between the freeze and the day of the count: part of the book, so hidden with it.
    movedQty: showBook && row.counted_qty !== null ? (row.moved_qty ?? 0) : null,
    countedOn: row.counted_on,
    countedQty: row.counted_qty,
    varianceQty: variance,
    variancePct: variancePctValue,
    status: row.status,
    countedAt: row.counted_at,
    countedBy: row.counted_by,
    movementId: row.movement_id,
  };
}

// --- create -----------------------------------------------------------------------------------------

export interface StocktakeCreateInput {
  type?: string;
  freezeAt?: string;
  warehouseId?: string;
  locationIds?: string[];
  itemIds?: string[];
  abcClasses?: string[];
  includeZeroQty?: boolean;
  blindCount?: boolean;
  varianceQtyThreshold?: number;
  variancePctThreshold?: number;
  notes?: string;
  /** US-J04.9: how many people count each line; left out, `stock.counts_per_line`. */
  countsPerLine?: number;
  /** Why this session has fewer counts per line than the company asks for. */
  overrideReason?: string;
  idempotencyKey?: string;
}

/** A stable hash of the selection, for audit and for detecting a same-selection re-open (spec §4). */
function selectionHash(input: StocktakeCreateInput, freezeAt: string, type: string): string {
  const norm = {
    type,
    freezeAt,
    warehouseId: input.warehouseId ?? null,
    locationIds: [...(input.locationIds ?? [])].sort(),
    itemIds: [...(input.itemIds ?? [])].sort(),
    abcClasses: [...(input.abcClasses ?? [])].sort(),
    includeZeroQty: input.includeZeroQty === true,
  };
  return JSON.stringify(norm);
}

/**
 * Open a session (spec §2 US-J04.1 / US-J04.2). Freezes one line per (item, location [, lot, serial])
 * whose J02 balance-as-of `freeze_at` is non-zero (or every group, when includeZeroQty), scoped by the
 * optional warehouse / location / item filters. `book_qty` IS the canonical J02 read model
 * `SUM(stock_movement.qty) WHERE moved_at <= freeze_at`, so the snapshot is bit-identical to a direct
 * balance query (spec §8). §H-IDEMPOTENT: a replay of the key returns the original session.
 */
export function inventoryStocktakeCreate(ctx: WorkspaceContext, input: StocktakeCreateInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;

  const type = input.type ?? 'full';
  if (!SESSION_TYPE_SET.has(type)) {
    return err('invalid_input', { field: 'type', allowed: [...STOCKTAKE_SESSION_TYPES] });
  }
  // The freeze day defaults to the book's today, the calendar every stock movement is dated on (critic r2 R2-S1).
  const freezeAt = (input.freezeAt ?? bookToday(ctx)).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(freezeAt)) return err('invalid_input', { field: 'freezeAt' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const qtyThreshold = normaliseThreshold(input.varianceQtyThreshold);
  if (qtyThreshold === undefined) return err('invalid_input', { field: 'varianceQtyThreshold' });
  const pctThreshold = normaliseThreshold(input.variancePctThreshold);
  if (pctThreshold === undefined) return err('invalid_input', { field: 'variancePctThreshold' });

  const companyCounts = getSetting<number>(ctx, COUNTS_PER_LINE_SETTING);
  const countsPerLine = input.countsPerLine ?? companyCounts;
  if (!Number.isInteger(countsPerLine) || countsPerLine < 1 || countsPerLine > MOST_COUNTS) return err('invalid_input', { field: 'countsPerLine', min: 1, max: MOST_COUNTS });

  // Normalise the filter arrays defensively: a non-array (hostile input) is treated as absent, so the
  // faces stay in agreement rather than one throwing on a `for..of` over a number.
  const inputLocationIds = Array.isArray(input.locationIds) ? input.locationIds : [];
  const inputItemIds = Array.isArray(input.itemIds) ? input.itemIds : [];

  // §H-TENANT on every selection id: a foreign warehouse / location / item is not_found, never a
  // silent empty selection that leaks the existence of another workspace's ids by omission.
  if (input.warehouseId !== undefined && !warehouseExists(ctx, input.warehouseId)) {
    return err('not_found', { warehouseId: input.warehouseId });
  }
  for (const id of inputLocationIds) {
    if (typeof id === 'string' && !locationExists(ctx, id)) return err('not_found', { locationId: id });
  }
  for (const id of inputItemIds) {
    if (typeof id === 'string' && !itemExists(ctx, id)) return err('not_found', { itemId: id });
  }

  // §H-IDEMPOTENT: a replay returns the original session and its frozen lines.
  const existing = sessionByKey(ctx, input.idempotencyKey);
  if (existing !== undefined) {
    const lines = linesOf(ctx, existing.id);
    return ok({ session: mapSession(existing, lines), lines: lines.map((l) => mapLine(l, existing.blind_count === 1)) });
  }
  if (!isCalendarDate(freezeAt)) return err('invalid_input', { field: 'freezeAt' });

  // US-J04.9: fewer counts than the company asks for is an exception for one session, a person's with the right; a reason is kept when given (D204).
  let fewerReason: string | null = null;
  if (countsPerLine < companyCounts) {
    const lifted = liftOnce(ctx, { field: 'countsPerLine', asked: true, reason: input.overrideReason, reasonOptional: true }, err('fewer_counts_than_company', { countsPerLine, companyCounts, setting: COUNTS_PER_LINE_SETTING }));
    if ('refusal' in lifted) return lifted.refusal;
    fewerReason = lifted.reason;
  }

  // Freeze the book qty of every matching (item, location, lot, serial) key as of freeze_at. This IS
  // the J02 balance-as-of read (SUM over the append-only ledger), so the snapshot cannot drift from a
  // direct balance query executed at this instant (spec §8 live contract).
  const clauses = ['m.workspace_id = ?', 'm.moved_at <= ?'];
  const params: unknown[] = [ctx.workspaceId, freezeAt];
  if (typeof input.warehouseId === 'string' && input.warehouseId.length > 0) {
    clauses.push('m.location_id IN (SELECT id FROM stock_location WHERE workspace_id = ? AND warehouse_id = ?)');
    params.push(ctx.workspaceId, input.warehouseId);
  }
  const locIds = inputLocationIds.filter((s) => typeof s === 'string' && s.length > 0);
  if (locIds.length > 0) {
    clauses.push(`m.location_id IN (${locIds.map(() => '?').join(', ')})`);
    params.push(...locIds);
  }
  const itemIds = inputItemIds.filter((s) => typeof s === 'string' && s.length > 0);
  if (itemIds.length > 0) {
    clauses.push(`m.item_id IN (${itemIds.map(() => '?').join(', ')})`);
    params.push(...itemIds);
  }
  const having = input.includeZeroQty === true ? '' : 'HAVING COALESCE(SUM(m.qty), 0) != 0';
  const pairs = ctx.store.db
    .prepare(
      `SELECT m.item_id AS itemId, m.location_id AS locationId, m.lot_id AS lotId, m.serial_id AS serialId,
              COALESCE(SUM(m.qty), 0) AS bookQty
         FROM stock_movement m
        WHERE ${clauses.join(' AND ')}
        GROUP BY m.item_id, m.location_id, m.lot_id, m.serial_id
        ${having}
        ORDER BY m.item_id, m.location_id`,
    )
    .all(...params) as { itemId: string; locationId: string; lotId: string | null; serialId: string | null; bookQty: number }[];

  const blind = input.blindCount === true ? 1 : 0;
  const hash = selectionHash(input, freezeAt, type);

  return ctx.store.tx(() => {
    // The race the fast path cannot see: a concurrent create with the same key trips the unique index.
    const raced = sessionByKey(ctx, input.idempotencyKey as string);
    if (raced !== undefined) {
      const lines = linesOf(ctx, raced.id);
      return ok({ session: mapSession(raced, lines), lines: lines.map((l) => mapLine(l, raced.blind_count === 1)) });
    }
    const sessionId = ctx.ids.next('cyclect');
    const now = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO cycle_count_session
           (id, workspace_id, type, status, freeze_at, blind_count, warehouse_id, selection_hash,
            variance_qty_threshold, variance_pct_threshold, notes, total_lines, counts_per_line, created_by,
            idempotency_key, created_at, updated_at)
         VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        ctx.workspaceId,
        type,
        freezeAt,
        blind,
        input.warehouseId ?? null,
        hash,
        qtyThreshold,
        pctThreshold,
        input.notes ?? null,
        pairs.length,
        countsPerLine,
        ctx.actor,
        input.idempotencyKey,
        now,
        now,
      );
    const insertLine = ctx.store.db.prepare(
      `INSERT INTO cycle_count_line
         (id, session_id, workspace_id, item_id, location_id, lot_id, serial_id, book_qty, counted_qty,
          status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending', ?, ?)`,
    );
    for (const p of pairs) {
      insertLine.run(
        ctx.ids.next('cyclctln'),
        sessionId,
        ctx.workspaceId,
        p.itemId,
        p.locationId,
        p.lotId,
        p.serialId,
        p.bookQty,
        now,
        now,
      );
    }
    ctx.audit.record({ entityKind: 'cycle_count_session', entityId: sessionId, action: 'create', actor: ctx.actor, at: now });
    if (fewerReason !== null) {
      ctx.audit.record({ entityKind: 'cycle_count_session', entityId: sessionId, action: `fewer_counts_than_company: ${countsPerLine} of ${companyCounts}${fewerReason === '' ? '' : `: ${fewerReason}`}`, actor: ctx.actor, at: now });
    }
    const row = findSession(ctx, sessionId) as SessionRow;
    const lines = linesOf(ctx, sessionId);
    return ok({
      session: mapSession(row, lines),
      lines: lines.map((l) => mapLine(l, blind === 1)),
      warning: pairs.length === 0 ? 'empty_selection' : undefined,
    });
  });
}

function normaliseThreshold(v: number | undefined): number | undefined {
  if (v === undefined) return 0;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return undefined;
  return v;
}

// --- count ------------------------------------------------------------------------------------------

export interface StocktakeCountInput {
  sessionId?: string;
  lines?: Array<{ itemId?: string; locationId?: string; lotId?: string | null; serialId?: string | null; countedQty?: number; countedOn?: string }>;
  /** US-J04.9: whose count this is, as on their sheet; left out, the signed-in person. */
  countedBy?: string;
  /** US-J04.11: the day the figures were counted; a line may name its own. */
  countedOn?: string;
  idempotencyKey?: string;
}

/** Whose count a name says it is: the same person whatever the case, the Unicode form or the spacing of the name. */
const samePerson = (name: string): string => normalizeText(name, 'NFC').trim().replace(/\s+/gu, ' ').toLowerCase();

/** The figures that stand for a line: one per person, oldest first. */
interface StandingCount {
  id: string;
  countedBy: string;
  qty: number;
  /** US-J04.11: the day this person counted; null on a count from before the day was kept. */
  countedOn: string | null;
}
const standing = (ctx: WorkspaceContext, lineId: string): StandingCount[] =>
  ctx.store.db
    .prepare(
      'SELECT id, counted_by AS countedBy, qty, counted_on AS countedOn FROM cycle_count_entry WHERE workspace_id = ? AND line_id = ? AND superseded_at IS NULL ORDER BY rowid',
    )
    .all(ctx.workspaceId, lineId) as unknown as StandingCount[];

/**
 * US-J04.9: the figure enough people agree on, or null: too few counted yet, or they differ and another count decides. Two
 * figures that both have enough people (two and two) are a difference as well.
 *
 * US-J04.11: people may count on different days with goods moving in between, so each figure is first taken back to the
 * freeze day (the figure less what moved from the freeze to that person's day, read now). 10 on the freeze day and 7 two
 * days later, after 3 left, are the same count. The answer is in the terms of the latest of those days: the figure as it
 * lay there on that day, the day, and what moved up to it, which is what the commit checks again.
 * Nothing of a person's set-off is stored, so the commit also judges the counts again (`countsStillAgree`): movements entered
 * late can undo an agreement without changing the line's own set-off (+3 on one day, -3 on the next).
 */
function agreedFigure(
  ctx: WorkspaceContext,
  shelf: CountShelf,
  freezeAt: string,
  entries: readonly StandingCount[],
  needed: number,
): { qty: number; countedOn: string; movedQty: number } | null {
  const today = bookToday(ctx);
  // A count without its day cannot be compared once goods moved: no figure, the people count anew (as one count does, US-J04.11).
  if (entries.some((e) => e.countedOn === null) && movedBetween(ctx, shelf, freezeAt, today) !== 0) return null;
  const taken = entries.map((e) => {
    const countedOn = e.countedOn ?? today;
    const movedQty = movedBetween(ctx, shelf, freezeAt, countedOn);
    return { atFreeze: e.qty - movedQty, countedOn, movedQty };
  });
  const times = new Map<number, number>();
  for (const e of taken) times.set(e.atFreeze, (times.get(e.atFreeze) ?? 0) + 1);
  const agreed = [...times].filter(([, n]) => n >= needed);
  if (agreed.length !== 1) return null;
  const atFreeze = (agreed[0] as [number, number])[0];
  const last = taken.filter((e) => e.atFreeze === atFreeze).reduce((a, b) => (b.countedOn > a.countedOn ? b : a));
  return { qty: atFreeze + last.movedQty, countedOn: last.countedOn, movedQty: last.movedQty };
}

/**
 * US-J04.9 with US-J04.11, at commit: every line of a session with several counts is judged again from the counts that stand,
 * with the movements as they are now. A line whose people no longer agree, or agree on another figure, day or set-off than
 * the line carries, refuses the commit and writes nothing; a new count of the line takes the movements in.
 */
function countsStillAgree(ctx: WorkspaceContext, session: SessionRow, lines: readonly LineRow[]): Result | undefined {
  if (session.counts_per_line <= 1) return undefined;
  const freezeAt = session.freeze_at.slice(0, 10);
  const changed: Record<string, unknown>[] = [];
  for (const l of lines) {
    const shelf = { itemId: l.item_id, locationId: l.location_id, lotId: l.lot_id, serialId: l.serial_id, byLot: true };
    const now = agreedFigure(ctx, shelf, freezeAt, standing(ctx, l.id), session.counts_per_line);
    if (now !== null && now.qty === l.counted_qty && now.countedOn === l.counted_on && now.movedQty === (l.moved_qty ?? 0)) continue;
    changed.push({ lineId: l.id, itemId: l.item_id, locationId: l.location_id, lotId: l.lot_id, serialId: l.serial_id, frozenBookQty: l.book_qty, countedOn: l.counted_on, movedQty: l.moved_qty, countsAgree: false });
  }
  return changed.length > 0 ? err('count_book_changed', { sessionId: session.id, freezeAt, lines: changed }) : undefined;
}

/** What a line of such a session says beside its figure. Another person's figure stays unsaid until enough have counted. */
function countsOf(ctx: WorkspaceContext, session: SessionRow, row: LineRow): Record<string, unknown> {
  if (session.counts_per_line <= 1) return {};
  const entries = standing(ctx, row.id);
  const enough = entries.length >= session.counts_per_line;
  return { countsTaken: entries.length, ...(enough ? { counts: entries.map(({ countedBy, qty, countedOn }) => ({ countedBy, qty, countedOn })), countsDiffer: row.counted_qty === null } : {}) };
}

/**
 * Record counted quantities for one or more lines of an open session (spec §2 US-J04.3). Last write
 * wins while the session is open; a counted quantity may be 0 (an explicit empty bin). Each counted
 * line is classified against the session thresholds: zero variance auto-approves, a material variance
 * enters review_required, else counted. Blind mode still hides book_qty in the response.
 * The difference is taken against the book on the day of the count (US-J04.11, `countDayOf`).
 */
export function inventoryStocktakeCount(ctx: WorkspaceContext, input: StocktakeCountInput): Result {
  return ctx.store.tx(() => countLocked(ctx, input));
}

/** Reads, judges and writes under the write lock: another process may count, approve or commit at the same moment. */
function countLocked(ctx: WorkspaceContext, input: StocktakeCountInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const session = findSession(ctx, input.sessionId);
  if (session === undefined) return err('not_found', { sessionId: input.sessionId });
  if (session.status !== 'open' && session.status !== 'review') {
    return err('stocktake_not_open', { sessionId: session.id, status: session.status });
  }
  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    return err('invalid_input', { field: 'lines' });
  }
  for (const l of input.lines) {
    if (typeof l.countedQty !== 'number' || !Number.isInteger(l.countedQty) || l.countedQty < 0) {
      return err('invalid_input', { field: 'countedQty', itemId: l.itemId });
    }
  }

  const several = session.counts_per_line > 1;
  const name = input.countedBy === undefined ? undefined : typeof input.countedBy === 'string' ? input.countedBy.trim() : '';
  if (name !== undefined && (name.length === 0 || name.length > 100)) return err('invalid_input', { field: 'countedBy', maxLength: 100 });
  if (name !== undefined && !several) return err('invalid_input', { field: 'countedBy', reason: 'one count per line in this session' });
  // §H-IDEMPOTENT: a replay of the same count returns the original result and writes nothing, also when goods moved since.
  const cached = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'inventory_stocktake_count');
  if (cached !== undefined) return cached;

  // Resolve every target line BEFORE the idempotent write, so a bad line is a clean not_found rather
  // than a cached error or a partial update (the money-path partial-write discipline, one register up).
  const resolved: { row: LineRow; counted: number; countedOn: string; movedQty: number; status: StocktakeLineStatus }[] = [];
  for (const l of input.lines) {
    const row = findLine(ctx, session.id, l);
    if (row === undefined) {
      return err('not_found', { reason: 'line_not_in_session', itemId: l.itemId, locationId: l.locationId });
    }
    const counted = l.countedQty as number;
    const day = countDayOf(
      ctx,
      { itemId: row.item_id, locationId: row.location_id, lotId: row.lot_id, serialId: row.serial_id, byLot: true },
      session.freeze_at.slice(0, 10),
      l.countedOn ?? input.countedOn,
    );
    if ('refusal' in day) return day.refusal;
    resolved.push({ row, counted, ...day, status: classifyLine(session, row.book_qty + day.movedQty, counted) });
  }

  return ctx.store.rememberIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'inventory_stocktake_count', () => {
    const now = ctx.clock.now();
    const updatedIds: string[] = [];
    for (const { row, counted, countedOn, movedQty, status } of resolved) {
      if (several) {
        const who = name ?? ctx.actor;
        for (const e of standing(ctx, row.id)) {
          if (samePerson(e.countedBy) === samePerson(who)) ctx.store.db.prepare('UPDATE cycle_count_entry SET superseded_at = ? WHERE workspace_id = ? AND id = ?').run(now, ctx.workspaceId, e.id);
        }
        ctx.store.db
          .prepare(
            'INSERT INTO cycle_count_entry (id, workspace_id, session_id, line_id, counted_by, entered_by, qty, counted_at, counted_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(ctx.ids.next('cyclecnt'), ctx.workspaceId, session.id, row.id, who, ctx.actor, counted, now, countedOn);
        // The line has a figure only once enough people have the same one; until then it is as uncounted as before.
        const agreed = agreedFigure(
          ctx,
          { itemId: row.item_id, locationId: row.location_id, lotId: row.lot_id, serialId: row.serial_id, byLot: true },
          session.freeze_at.slice(0, 10),
          standing(ctx, row.id),
          session.counts_per_line,
        );
        ctx.store.db
          .prepare(
            // A person approved a difference: it stands only while the line keeps the same set-off (US-J04.11).
            `UPDATE cycle_count_line SET counted_qty = ?, status = ?, counted_at = ?, counted_by = ?, updated_at = ?,
                    approved_qty = CASE WHEN moved_qty = ? THEN approved_qty END, counted_on = ?, moved_qty = ?
              WHERE workspace_id = ? AND id = ?`,
          )
          .run(
            agreed?.qty ?? null,
            agreed === null ? 'pending' : classifyLine(session, row.book_qty + agreed.movedQty, agreed.qty),
            agreed === null ? null : now,
            agreed === null ? null : ctx.actor,
            now,
            agreed?.movedQty ?? null,
            agreed?.countedOn ?? null,
            agreed?.movedQty ?? null,
            ctx.workspaceId,
            row.id,
          );
        updatedIds.push(row.id);
        continue;
      }
      ctx.store.db
        .prepare(
          // A person approved a difference, not a figure: when the same figure now stands for another one, the approval is gone.
          `UPDATE cycle_count_line SET counted_qty = ?, status = ?, counted_at = ?, counted_by = ?, updated_at = ?,
                  approved_qty = CASE WHEN moved_qty = ? THEN approved_qty END, counted_on = ?, moved_qty = ?
             WHERE workspace_id = ? AND id = ?`,
        )
        .run(counted, status, now, ctx.actor, now, movedQty, countedOn, movedQty, ctx.workspaceId, row.id);
      updatedIds.push(row.id);
    }
    // A session with any counted line that needs attention sits in 'review'; otherwise it stays open.
    // (Purely a header hint for list views; the commit gate re-derives from the lines regardless.)
    const lines = linesOf(ctx, session.id);
    const anyReview = lines.some((x) => x.status === 'review_required');
    const nextStatus = anyReview ? 'review' : 'open';
    if (nextStatus !== session.status) {
      ctx.store.db
        .prepare("UPDATE cycle_count_session SET status = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
        .run(nextStatus, now, ctx.workspaceId, session.id);
    }
    const fresh = findSession(ctx, session.id) as SessionRow;
    const updated = lines.filter((x) => updatedIds.includes(x.id));
    return ok({
      session: mapSession(fresh, lines),
      updatedLines: updated.map((l) => ({ ...mapLine(l, session.blind_count === 1), ...countsOf(ctx, session, l) })),
    });
  });
}

function findLine(
  ctx: WorkspaceContext,
  sessionId: string,
  key: { itemId?: string; locationId?: string; lotId?: string | null; serialId?: string | null },
): LineRow | undefined {
  return ctx.store.db
    .prepare(
      `SELECT ${LINE_COLUMNS} FROM cycle_count_line
        WHERE workspace_id = ? AND session_id = ? AND item_id = ? AND location_id = ?
          AND COALESCE(lot_id, '') = ? AND COALESCE(serial_id, '') = ?`,
    )
    .get(
      ctx.workspaceId,
      sessionId,
      key.itemId ?? '',
      key.locationId ?? '',
      key.lotId ?? '',
      key.serialId ?? '',
    ) as LineRow | undefined;
}

// --- report (pure read model, P5) -------------------------------------------------------------------

export function inventoryStocktakeReport(ctx: WorkspaceContext, input: { sessionId?: string }): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const session = findSession(ctx, input.sessionId);
  if (session === undefined) return err('not_found', { sessionId: input.sessionId });
  const lines = linesOf(ctx, session.id);
  // Once the session reaches review or is terminal, book is revealed even for a blind count.
  const hideBook = session.blind_count === 1 && session.status === 'open';

  let totalOver = 0;
  let totalUnder = 0;
  let absVariance = 0;
  let exceeding = 0;
  for (const l of lines) {
    if (l.counted_qty === null) continue;
    const vq = varianceQty(bookOnCountDay(l), l.counted_qty);
    if (vq > 0) totalOver += vq;
    if (vq < 0) totalUnder += vq;
    absVariance += Math.abs(vq);
    if (l.status === 'review_required') exceeding += 1;
  }
  return ok({
    session: mapSession(session, lines),
    lines: lines.map((l) => ({ ...mapLine(l, hideBook), ...countsOf(ctx, session, l) })),
    totals: { over: totalOver, under: totalUnder, absVariance, exceedingThreshold: exceeding },
  });
}

// --- approve / request recount ----------------------------------------------------------------------

export interface StocktakeApproveInput {
  sessionId?: string;
  lineIds?: string[] | 'all_review_required';
  /** The figures the person looked at. One that was counted anew since is not approved unseen. */
  seen?: { lineId?: unknown; countedQty?: unknown }[];
  idempotencyKey?: string;
}

/**
 * An `approved` line with a difference that carries no person's stamp at its counted quantity: approved before the
 * D284 columns existed (`approved_qty` NULL), or by a governed seat before approval became a person's act. A person
 * approving it again stamps it, so the agent's commit can go on (critic round 3 on the governance fix: before, the
 * re-approval answered ok and wrote nothing).
 */
function unstampedApproval(ctx: WorkspaceContext, l: LineRow): boolean {
  if (l.status !== 'approved' || l.counted_qty === null || l.counted_qty === bookOnCountDay(l)) return false;
  return differencesWithoutPerson(ctx, [l.id]).length > 0;
}

/**
 * Approve review-required (or counted) lines so they may commit (spec §2 US-J04.5). An `approved` line with a
 * difference that no person stamped is stamped again (`unstampedApproval`).
 */
export function inventoryStocktakeApproveLines(ctx: WorkspaceContext, input: StocktakeApproveInput): Result {
  return ctx.store.tx(() => approveLinesLocked(ctx, input));
}

/** Reads, judges and writes under the write lock: another process may count, approve or commit at the same moment. */
function approveLinesLocked(ctx: WorkspaceContext, input: StocktakeApproveInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  // D284 dec-6 (fixed, no setting): approving a stocktake difference lets it post; that is a person's act. A governed
  // seat (the agent, a token, a plugin's call) is refused however it reaches this verb; it may still count.
  if (isGovernedSeat(ctx.store, ctx.actor)) {
    return err('person_only', { sessionId: input.sessionId ?? null, reason: 'a person approves a stocktake difference; the agent may count and prepare it' });
  }
  const session = findSession(ctx, input.sessionId);
  if (session === undefined) return err('not_found', { sessionId: input.sessionId });
  if (session.status !== 'open' && session.status !== 'review') {
    return err('stocktake_not_open', { sessionId: session.id, status: session.status });
  }

  // Resolve the target lines and validate BEFORE the idempotent write (no cached error, no partial).
  const lines = linesOf(ctx, session.id);
  const targetIds = new Set(
    input.lineIds === 'all_review_required'
      ? lines.filter((l) => l.status === 'review_required').map((l) => l.id)
      : Array.isArray(input.lineIds)
        ? input.lineIds
        : [],
  );
  for (const l of lines) {
    if (!targetIds.has(l.id)) continue;
    // Only a counted line can be approved; approving an uncounted line would approve nothing.
    if (l.counted_qty === null) return err('uncounted_or_unapproved_lines', { lineId: l.id, status: l.status });
  }

  const cached = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'inventory_stocktake_approve_lines');
  if (cached !== undefined) return cached;

  if (input.seen !== undefined) {
    if (!Array.isArray(input.seen)) return err('invalid_input', { field: 'seen' });
    const now = new Map(lines.map((l) => [l.id, l.counted_qty]));
    const said = new Map(input.seen.map((s) => [s?.lineId, s?.countedQty]));
    const changed = [...targetIds].filter((id) => now.has(id) && (!said.has(id) || said.get(id) !== now.get(id)));
    if (changed.length > 0) return err('count_changed', { sessionId: session.id, lines: changed.map((id) => ({ lineId: id, seen: said.get(id) ?? null, countedQty: now.get(id) ?? null })) });
  }

  return ctx.store.rememberIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'inventory_stocktake_approve_lines', () => {
    const now = ctx.clock.now();
    for (const l of lines) {
      if (!targetIds.has(l.id)) continue;
      if (l.status === 'review_required' || l.status === 'counted' || unstampedApproval(ctx, l)) {
        ctx.store.db
          .prepare("UPDATE cycle_count_line SET status = 'approved', approved_qty = counted_qty, approved_by = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
          .run(ctx.actor ?? null, now, ctx.workspaceId, l.id);
        // Who approved the difference, and when, on the audit trail (Freigaben `wo-stocktake-trace`).
        ctx.audit.record({ entityKind: 'cycle_count_line', entityId: l.id, action: 'approve', actor: ctx.actor, at: now });
      }
    }
    return finaliseHeaderStatus(ctx, session.id, now);
  });
}

export interface StocktakeRecountInput {
  sessionId?: string;
  lineIds?: string[];
  reason?: string;
  idempotencyKey?: string;
}

/** Send lines back to pending, clearing their count so they must be recounted (spec §2 US-J04.5). */
export function inventoryStocktakeRequestRecount(ctx: WorkspaceContext, input: StocktakeRecountInput): Result {
  return ctx.store.tx(() => requestRecountLocked(ctx, input));
}

/** Reads, judges and writes under the write lock: another process may count, approve or commit at the same moment. */
function requestRecountLocked(ctx: WorkspaceContext, input: StocktakeRecountInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  if (!Array.isArray(input.lineIds) || input.lineIds.length === 0) {
    return err('invalid_input', { field: 'lineIds' });
  }
  const session = findSession(ctx, input.sessionId);
  if (session === undefined) return err('not_found', { sessionId: input.sessionId });
  if (session.status !== 'open' && session.status !== 'review') {
    return err('stocktake_not_open', { sessionId: session.id, status: session.status });
  }

  const cached = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'inventory_stocktake_request_recount');
  if (cached !== undefined) return cached;

  return ctx.store.rememberIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'inventory_stocktake_request_recount', () => {
    const now = ctx.clock.now();
    const ids = new Set(input.lineIds as string[]);
    const lines = linesOf(ctx, session.id);
    for (const l of lines) {
      if (!ids.has(l.id)) continue;
      ctx.store.db
        .prepare(
          `UPDATE cycle_count_line SET status = 'pending', counted_qty = NULL, counted_at = NULL, counted_by = NULL, counted_on = NULL, moved_qty = NULL, approved_qty = NULL, approved_by = NULL, updated_at = ?
             WHERE workspace_id = ? AND id = ?`,
        )
        .run(now, ctx.workspaceId, l.id);
      // US-J04.9: everybody counts the line again.
      ctx.store.db.prepare('UPDATE cycle_count_entry SET superseded_at = ? WHERE workspace_id = ? AND line_id = ? AND superseded_at IS NULL').run(now, ctx.workspaceId, l.id);
    }
    return finaliseHeaderStatus(ctx, session.id, now);
  });
}

/** Recompute the header status (open vs review) and return the fresh session + lines. */
function finaliseHeaderStatus(ctx: WorkspaceContext, sessionId: string, now: string): Result {
  const lines = linesOf(ctx, sessionId);
  const session = findSession(ctx, sessionId) as SessionRow;
  const anyReview = lines.some((l) => l.status === 'review_required');
  const nextStatus = anyReview ? 'review' : 'open';
  if (nextStatus !== session.status && session.status !== 'committed' && session.status !== 'cancelled') {
    ctx.store.db
      .prepare('UPDATE cycle_count_session SET status = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(nextStatus, now, ctx.workspaceId, sessionId);
  }
  const fresh = findSession(ctx, sessionId) as SessionRow;
  return ok({ session: mapSession(fresh, lines), lines: lines.map((l) => ({ ...mapLine(l, fresh.blind_count === 1 && fresh.status === 'open'), ...countsOf(ctx, fresh, l) })) });
}

// --- commit (the money path) ------------------------------------------------------------------------

/** A carrier that rolls the commit transaction back with a structured Result (the partial-write trap). */
class CommitAbort {
  constructor(public readonly result: Result) {}
}

export interface StocktakeCommitInput {
  sessionId?: string;
  idempotencyKey?: string;
  /**
   * D299 rule 1b on a count: the lines (by `lineId`) whose surplus a person books past a refusing site (`not_kept`, or a
   * `refuse` purchase block), each through the ONE override decision (`items.blocks.override`, `override_item_block`,
   * the reason under `by_right_reason`), recorded once when its movement is minted. Default none: exactly today.
   */
  overrides?: { lineId?: string; overrideReason?: string | null }[] | null;
}

/** One line of a count about to commit, in either engine's shape (J04 groups by lot and serial, D01 does not). */
export interface CountCommitLine {
  lineId: string;
  itemId: string;
  locationId: string;
  lotId: string | null;
  serialId: string | null;
  bookQty: number;
  /** US-J04.11: the day the figure was counted (null: counted before TILL kept it) and what had moved since the freeze. */
  countedOn: string | null;
  movedQty: number;
}

/**
 * THE ONE COUNT-COMMIT GUARD both count engines call before they book a difference (Lager lg-cnt-two and
 * lg-cnt-moved, 24.11.2026). A count books `counted - book` against the book it froze at open, so the
 * commit is only right while that book still holds:
 *
 *  1. `stocktake_counted_elsewhere` (lg-cnt-two): another count (J04 `stocktake_session` or D01
 *     `stocktake`) booked a difference on the same item and location AFTER this count was opened. Both
 *     counted the same shelf; booking this one too would apply the same physical count twice (book 10,
 *     both counted 7, on hand 4). Checked first, as the more specific cause.
 *  2. `count_book_changed` (lg-cnt-moved, n24, decision e20's default): the book as of the freeze is no
 *     longer the frozen figure, because a movement dated on or before the freeze was booked after the
 *     open. The lines are named with both figures. (e20's alternative, rebasing the difference on the new
 *     book, is not built; it would be the setting `stock.count_book_changed`.) The same refusal, with
 *     `countedOn`, `movedQty` and `movedQtyNow`, when a movement dated between the freeze and the day of the
 *     count was booked after the figure was entered: the difference was taken without it (US-J04.11).
 *
 * Pure reads, §H-TENANT on every query; the caller runs it before any write, so a refusal mints nothing.
 * Returns the refusal, or `undefined` when the count may book.
 */
export function countCommitConflicts(
  ctx: WorkspaceContext,
  session: { id: string; createdAt: string; freezeAt: string; byLot: boolean },
  lines: readonly CountCommitLine[],
): Result | undefined {
  const otherCounts = ctx.store.db.prepare(
    `SELECT DISTINCT ref_kind AS refKind, ref_id AS refId FROM stock_movement
      WHERE workspace_id = ? AND item_id = ? AND location_id = ?
        AND ref_kind IN ('stocktake', 'stocktake_session') AND ref_id IS NOT ? AND created_at > ?
      ORDER BY ref_id`,
  );
  const elsewhere: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const l of lines) {
    const pair = `${l.itemId}|${l.locationId}`;
    if (seen.has(pair)) continue;
    seen.add(pair);
    const others = otherCounts.all(ctx.workspaceId, l.itemId, l.locationId, session.id, session.createdAt) as {
      refKind: string;
      refId: string;
    }[];
    if (others.length > 0) {
      elsewhere.push({
        lineId: l.lineId,
        itemId: l.itemId,
        locationId: l.locationId,
        countedIn: others.map((o) => ({ engine: o.refKind === 'stocktake' ? 'stock_stocktake' : 'inventory_stocktake', sessionId: o.refId })),
      });
    }
  }
  if (elsewhere.length > 0) return err('stocktake_counted_elsewhere', { sessionId: session.id, lines: elsewhere });

  const freezeAt = session.freezeAt.slice(0, 10);
  const bookNow = session.byLot
    ? ctx.store.db.prepare(
        `SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement
          WHERE workspace_id = ? AND item_id = ? AND location_id = ? AND lot_id IS ? AND serial_id IS ? AND moved_at <= ?`,
      )
    : ctx.store.db.prepare(
        `SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement
          WHERE workspace_id = ? AND item_id = ? AND location_id = ? AND moved_at <= ?`,
      );
  const changed: Record<string, unknown>[] = [];
  for (const l of lines) {
    const row = (
      session.byLot
        ? bookNow.get(ctx.workspaceId, l.itemId, l.locationId, l.lotId, l.serialId, freezeAt)
        : bookNow.get(ctx.workspaceId, l.itemId, l.locationId, freezeAt)
    ) as { n: number };
    if (row.n !== l.bookQty) {
      changed.push({
        lineId: l.lineId,
        itemId: l.itemId,
        locationId: l.locationId,
        lotId: l.lotId,
        serialId: l.serialId,
        frozenBookQty: l.bookQty,
        bookQtyNow: row.n,
      });
      continue;
    }
    // A figure from before TILL kept its day is judged as counted today: nothing moved, it books; goods moved, it is counted anew.
    const countedOn = l.countedOn ?? bookToday(ctx);
    const movedQtyNow = movedBetween(ctx, { ...l, byLot: session.byLot }, freezeAt, countedOn);
    if (movedQtyNow !== l.movedQty) {
      changed.push({
        lineId: l.lineId,
        itemId: l.itemId,
        locationId: l.locationId,
        lotId: l.lotId,
        serialId: l.serialId,
        frozenBookQty: l.bookQty,
        bookQtyNow: row.n,
        countedOn: l.countedOn,
        movedQty: l.movedQty,
        movedQtyNow,
      });
    }
  }
  if (changed.length > 0) return err('count_book_changed', { sessionId: session.id, freezeAt, lines: changed });
  return undefined;
}

/**
 * The difference lines no person approved AT THE QUANTITY BEING BOOKED: a line counts as approved only while its
 * `approved_qty` (written by `inventory_stocktake_approve_lines`, which refuses a governed seat, D284) equals its
 * counted quantity and the approver is not a governed seat. A recount after the approval needs a new approval.
 */
export function differencesWithoutPerson(ctx: WorkspaceContext, lineIds: readonly string[]): string[] {
  if (lineIds.length === 0) return [];
  const rows = ctx.store.db
    .prepare(
      `SELECT id, counted_qty, approved_qty, approved_by FROM cycle_count_line WHERE workspace_id = ? AND id IN (${lineIds.map(() => '?').join(', ')})`,
    )
    .all(ctx.workspaceId, ...lineIds) as { id: string; counted_qty: number | null; approved_qty: number | null; approved_by: string | null }[];
  const byPerson = new Set(
    rows
      .filter((r) => r.approved_qty !== null && r.approved_qty === r.counted_qty && r.approved_by !== null && !isGovernedSeat(ctx.store, r.approved_by))
      .map((r) => r.id),
  );
  return lineIds.filter((id) => !byPerson.has(id));
}

/**
 * Commit a reviewed session (spec §2 US-J04.6). For every line with a non-zero variance, mint ONE J02
 * `inventoryMove` (movement_type `adjustment`, signed qty = counted - book on the day of the count, dated at freeze_at,
 * ref_kind `stocktake_session`), record the movement id on the line, and mark the session committed:
 * all atomically. No quantity is written by J04; on-hand is the SUM over the movements J02 holds.
 *
 * §H-IDEMPOTENT twice over: the commit result is cached under (workspace, key), AND each variance line
 * mints under a movement key derived from (session, line), so `inventoryMove`'s own unique index posts
 * no second row even if the cache were bypassed. Period lock is asserted for the movement date before
 * anything is minted; a locked or sealed period is refused with `period_locked`.
 */
export function inventoryStocktakeCommit(ctx: WorkspaceContext, input: StocktakeCommitInput): Result {
  try {
    return ctx.store.tx(() => commitLocked(ctx, input));
  } catch (e) {
    // Caught out here, not inside: a refusal at a later line rolls the whole transaction back, so neither the key nor
    // the mark of a carried-out proposal is written for a commit that booked nothing.
    if (e instanceof CommitAbort) return e.result;
    throw e;
  }
}

/** Reads, judges and writes under the write lock: another process may count, approve or commit at the same moment. */
function commitLocked(ctx: WorkspaceContext, input: StocktakeCommitInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const session = findSession(ctx, input.sessionId);
  if (session === undefined) return err('not_found', { sessionId: input.sessionId });

  // §H-IDEMPOTENT: a replay returns the original commit result; variances never post twice.
  const cached = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'inventory_stocktake_commit');
  if (cached !== undefined) return cached;

  if (session.status === 'committed') return err('already_committed', { sessionId: session.id });
  if (session.status !== 'open' && session.status !== 'review') {
    return err('stocktake_not_open', { sessionId: session.id, status: session.status });
  }

  const lines = linesOf(ctx, session.id);
  const blocking = lines.filter((l) => l.status === 'pending' || l.status === 'review_required' || l.counted_qty === null);
  if (blocking.length > 0) {
    return err('uncounted_or_unapproved_lines', {
      sessionId: session.id,
      lines: blocking.map((l) => ({ lineId: l.id, itemId: l.item_id, locationId: l.location_id, status: l.status })),
    });
  }

  // D284 dec-6 (fixed, no setting; critic on the governance fix): a governed seat books a stocktake difference only
  // once a person approved that line. The session tolerances are input, so a seat that set them wide (no line
  // `review_required`) would otherwise post any difference with nobody looking. A person commits as before.
  if (isGovernedSeat(ctx.store, ctx.actor)) {
    const unapproved = differencesWithoutPerson(
      ctx,
      lines.filter((l) => l.counted_qty !== null && varianceQty(bookOnCountDay(l), l.counted_qty) !== 0).map((l) => l.id),
    );
    if (unapproved.length > 0) {
      return err('person_only', {
        sessionId: session.id,
        lineIds: unapproved,
        reason: 'a person approves every stocktake difference before the agent books it',
      });
    }
  }

  // Period lock, before any mint: the movement is stamped with freeze_at, so a sealed year cannot be
  // back-dated into (spec §7). This also covers a soft-locked open period.
  // An older session can stand on a day that does not exist (2026-02-30): its differences are booked on the last real day
  // before it, which counts the same movements.
  const movedAt = lastRealDay(session.freeze_at.slice(0, 10)) ?? session.freeze_at.slice(0, 10);
  const periodOpen = ctx.periods.assertOpen(movedAt);
  if (!periodOpen.ok) return periodOpen;

  // lg-cnt-two / lg-cnt-moved: the frozen book must still hold, and no other count may have booked
  // this shelf since the open. Before any mint, so a refusal writes nothing.
  const conflict = countCommitConflicts(
    ctx,
    { id: session.id, createdAt: session.created_at, freezeAt: session.freeze_at, byLot: true },
    lines.map((l) => ({ lineId: l.id, itemId: l.item_id, locationId: l.location_id, lotId: l.lot_id, serialId: l.serial_id, bookQty: l.book_qty, countedOn: l.counted_on, movedQty: l.moved_qty ?? 0 })),
  );
  if (conflict !== undefined) return conflict;
  const undone = countsStillAgree(ctx, session, lines);
  if (undone !== undefined) return undone;

  // D299 (critic r3 LOW): the site rule of every surplus, asked before the transaction so each refused line is named
  // (with its item and warehouse) and a person's per-line override ask is decided by the same chokepoint
  // `inventory_move` asks. The commit stays all or nothing (today's behaviour): one refused line books none.
  const asks = new Map<string, { overrideBlock: true; overrideReason: string | null }>();
  if (input.overrides !== undefined && input.overrides !== null) {
    if (!Array.isArray(input.overrides)) return err('invalid_input', { field: 'overrides' });
    const known = new Set(lines.map((l) => l.id));
    for (const [index, o] of input.overrides.entries()) {
      if (o === null || typeof o !== 'object' || typeof o.lineId !== 'string') return err('invalid_input', { field: 'overrides', index });
      if (!known.has(o.lineId)) return err('not_found', { field: 'overrides', reason: 'line not in session', lineId: o.lineId });
      asks.set(o.lineId, { overrideBlock: true, overrideReason: typeof o.overrideReason === 'string' ? o.overrideReason : null });
    }
  }
  const siteRefused: { lineId: string; itemId: string; locationId: string; refusal: Result }[] = [];
  for (const l of lines) {
    const variance = l.counted_qty === null ? 0 : varianceQty(bookOnCountDay(l), l.counted_qty);
    if (variance <= 0) continue;
    const site = guardSiteMovement(ctx, { itemId: l.item_id, locationId: l.location_id, qty: variance, reversesMovementId: null }, asks.get(l.id) ?? {});
    if ('refusal' in site) siteRefused.push({ lineId: l.id, itemId: l.item_id, locationId: l.location_id, refusal: site.refusal });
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

  return ctx.store.rememberIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'inventory_stocktake_commit', () => {
    const now = ctx.clock.now();
    const description = session.type === 'full' ? 'stocktake' : 'cycle_count';
    const movementIds: string[] = [];
    for (const l of lines) {
      const counted = l.counted_qty as number; // every remaining line is counted/approved
      const variance = varianceQty(bookOnCountDay(l), counted);
      if (variance === 0) continue;
      // The ONE quantity path (OP13): a NEW append-only movement, never a stock-table write. The
      // `adjustment` type carries the signed variance straight through. unit_cost is left to J06 /
      // J03 (spec §4): quantity correctness does not depend on it, so it is null here.
      const res = inventoryMove(ctx, {
        itemId: l.item_id,
        locationId: l.location_id,
        lotId: l.lot_id,
        serialId: l.serial_id,
        qty: variance,
        movementType: 'adjustment',
        effectiveDate: movedAt,
        description,
        sourceDocumentType: 'stocktake_session',
        sourceDocumentId: session.id,
        idempotencyKey: `stk:${session.id}:${l.id}`,
        // D299 rule 1b: the person's ask for this line, decided again by the one chokepoint and recorded once.
        ...(variance > 0 ? asks.get(l.id) ?? {} : {}),
      });
      if (!res.ok) throw new CommitAbort(res);
      const movementId = (res as { movement?: { id?: string } }).movement?.id ?? null;
      ctx.store.db
        .prepare('UPDATE cycle_count_line SET movement_id = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
        .run(movementId, now, ctx.workspaceId, l.id);
      if (movementId !== null) movementIds.push(movementId);
    }
    // Mark the session committed (this UPDATE runs while OLD.status is still open/review, so the
    // freeze trigger passes; every later edit aborts). A full session names itself as the
    // Bestandesnachweis (OR 958c Abs. 2); a full E00 Inventar document is filed on top via the
    // files layer, and the reference is returned so an operator can link it.
    ctx.store.db
      .prepare(
        `UPDATE cycle_count_session SET status = 'committed', committed_at = ?, committed_by = ?, updated_at = ?
           WHERE workspace_id = ? AND id = ?`,
      )
      .run(now, ctx.actor, now, ctx.workspaceId, session.id);
    ctx.audit.record({ entityKind: 'cycle_count_session', entityId: session.id, action: 'commit', actor: ctx.actor, at: now });
    const fresh = findSession(ctx, session.id) as SessionRow;
    const freshLines = linesOf(ctx, session.id);
    return ok({
      session: mapSession(fresh, freshLines),
      movementIds,
      movementsMinted: movementIds.length,
      inventarDocumentId: fresh.inventar_document_id,
      bestandesnachweis: session.type === 'full' ? session.id : null,
      inventarWarning: session.type === 'full' && fresh.inventar_document_id === null ? 'inventar_document_pending' : undefined,
    });
  });
}

// --- cancel -----------------------------------------------------------------------------------------

export interface StocktakeCancelInput {
  sessionId?: string;
  reason?: string;
  idempotencyKey?: string;
}

/** Cancel an open / review session (spec §2 US-J04.7). No movements are written; the snapshot is kept. */
export function inventoryStocktakeCancel(ctx: WorkspaceContext, input: StocktakeCancelInput): Result {
  return ctx.store.tx(() => cancelLocked(ctx, input));
}

/** Reads, judges and writes under the write lock: another process may count, approve or commit at the same moment. */
function cancelLocked(ctx: WorkspaceContext, input: StocktakeCancelInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const session = findSession(ctx, input.sessionId);
  if (session === undefined) return err('not_found', { sessionId: input.sessionId });

  const cached = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'inventory_stocktake_cancel');
  if (cached !== undefined) return cached;

  if (session.status === 'committed') return err('already_committed', { sessionId: session.id });
  if (session.status === 'cancelled') {
    const lines = linesOf(ctx, session.id);
    return ok({ session: mapSession(session, lines) });
  }

  return ctx.store.rememberIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'inventory_stocktake_cancel', () => {
    const now = ctx.clock.now();
    ctx.store.db
      .prepare(
        `UPDATE cycle_count_session SET status = 'cancelled', cancelled_at = ?, cancel_reason = ?, updated_at = ?
           WHERE workspace_id = ? AND id = ?`,
      )
      .run(now, input.reason ?? null, now, ctx.workspaceId, session.id);
    ctx.audit.record({ entityKind: 'cycle_count_session', entityId: session.id, action: 'cancel', actor: ctx.actor, at: now });
    const fresh = findSession(ctx, session.id) as SessionRow;
    const lines = linesOf(ctx, session.id);
    return ok({ session: mapSession(fresh, lines) });
  });
}

// --- get / list -------------------------------------------------------------------------------------

export function inventoryStocktakeGet(ctx: WorkspaceContext, input: { sessionId?: string }): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const session = findSession(ctx, input.sessionId);
  if (session !== undefined) {
    const lines = linesOf(ctx, session.id);
    const hideBook = session.blind_count === 1 && session.status === 'open';
    return ok({ session: mapSession(session, lines), lines: lines.map((l) => ({ ...mapLine(l, hideBook), ...countsOf(ctx, session, l) })), legacy: false });
  }
  // Read-through to a legacy D01 stocktake (spec §2 US-J04.8): still queryable, never mutated by J04.
  const legacy = readLegacySession(ctx, input.sessionId);
  if (legacy !== undefined) return ok(legacy);
  return err('not_found', { sessionId: input.sessionId });
}

export interface StocktakeListInput {
  type?: string;
  status?: string | string[];
  from?: string;
  to?: string;
  warehouseId?: string;
  includeLegacy?: boolean;
}

export function inventoryStocktakeList(ctx: WorkspaceContext, input: StocktakeListInput = {}): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;

  const clauses = ['workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof input.type === 'string' && SESSION_TYPE_SET.has(input.type)) {
    clauses.push('type = ?');
    params.push(input.type);
  }
  const statuses = Array.isArray(input.status) ? input.status : typeof input.status === 'string' ? [input.status] : [];
  const validStatuses = statuses.filter((s): s is StocktakeSessionStatus =>
    (STOCKTAKE_SESSION_STATUSES as readonly string[]).includes(s),
  );
  if (validStatuses.length > 0) {
    clauses.push(`status IN (${validStatuses.map(() => '?').join(', ')})`);
    params.push(...validStatuses);
  }
  if (typeof input.from === 'string' && input.from.length > 0) {
    clauses.push('freeze_at >= ?');
    params.push(input.from.slice(0, 10));
  }
  if (typeof input.to === 'string' && input.to.length > 0) {
    clauses.push('freeze_at <= ?');
    params.push(input.to.slice(0, 10));
  }
  if (typeof input.warehouseId === 'string' && input.warehouseId.length > 0) {
    clauses.push('warehouse_id = ?');
    params.push(input.warehouseId);
  }

  const rows = ctx.store.db
    .prepare(`SELECT ${SESSION_COLUMNS} FROM cycle_count_session WHERE ${clauses.join(' AND ')} ORDER BY freeze_at DESC, created_at DESC`)
    .all(...params) as SessionRow[];

  const sessions = rows.map((r) => {
    const lines = linesOf(ctx, r.id);
    return mapSession(r, lines);
  });

  // Legacy D01 committed stocktakes, surfaced read-only alongside the J04 sessions (spec §2 US-J04.8).
  // Off by default so the common list stays a single-table read; opt in with includeLegacy.
  const legacy = input.includeLegacy === true ? listLegacySessions(ctx, input) : [];
  return ok({ sessions, legacy });
}

/**
 * D211: how many J04 sessions `inventoryStocktakeList({ status: statuses })` lists, as one COUNT over the
 * same table, status clause and tenant fence (the area figure "open" is `open` + `review`). The legacy
 * D01 stocktakes the list folds in only on request are not counted, exactly as the default list.
 */
export function countStocktakeSessions(ctx: WorkspaceContext, statuses: readonly string[]): number {
  if (statuses.length === 0) return 0;
  const row = ctx.store.db
    .prepare(`SELECT COUNT(*) AS n FROM cycle_count_session WHERE workspace_id = ? AND status IN (${statuses.map(() => '?').join(', ')})`)
    .get(ctx.workspaceId, ...statuses) as { n: number };
  return row.n;
}

// --- legacy D01 read-through ------------------------------------------------------------------------

interface LegacySessionRow {
  id: string;
  frozen_at: string;
  location_id: string | null;
  status: string;
  committed_by: string | null;
  inventar_document_id: string | null;
  committed_at: string | null;
}

/** Map a legacy D01 `stocktake_session` row to the J04 summary shape, flagged read-only. */
function mapLegacy(row: LegacySessionRow): Record<string, unknown> {
  return {
    id: row.id,
    type: 'full',
    status: row.status,
    freezeAt: row.frozen_at,
    warehouseId: null,
    locationId: row.location_id,
    inventarDocumentId: row.inventar_document_id,
    committedAt: row.committed_at,
    committedBy: row.committed_by,
    legacy: true,
  };
}

function readLegacySession(ctx: WorkspaceContext, sessionId: unknown): Record<string, unknown> | undefined {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined;
  const row = ctx.store.db
    .prepare(
      `SELECT id, frozen_at, location_id, status, committed_by, inventar_document_id, committed_at
         FROM stocktake_session WHERE workspace_id = ? AND id = ?`,
    )
    .get(ctx.workspaceId, sessionId) as LegacySessionRow | undefined;
  if (row === undefined) return undefined;
  const lines = ctx.store.db
    .prepare(
      `SELECT sl.id AS id, sl.item_id AS itemId, sl.location_id AS locationId, sl.book_qty AS bookQty,
              sl.counted_qty AS countedQty, sl.counted_qty - sl.book_qty - COALESCE(sl.moved_qty, 0) AS varianceQty,
              sl.counted_on AS countedOn, CASE WHEN sl.counted_qty IS NOT NULL THEN COALESCE(sl.moved_qty, 0) END AS movedQty,
              CASE WHEN sl.counted_qty IS NULL THEN 'pending' ELSE 'counted' END AS status,
              i.name AS itemName, loc.name AS locationName
         FROM stocktake_line sl
         LEFT JOIN item i ON i.workspace_id = sl.workspace_id AND i.id = sl.item_id
         LEFT JOIN stock_location loc ON loc.workspace_id = sl.workspace_id AND loc.id = sl.location_id
        WHERE sl.workspace_id = ? AND sl.session_id = ? ORDER BY i.name, loc.name`,
    )
    .all(ctx.workspaceId, sessionId) as Record<string, unknown>[];
  return { session: mapLegacy(row), lines, legacy: true };
}

function listLegacySessions(ctx: WorkspaceContext, input: StocktakeListInput): Record<string, unknown>[] {
  const clauses = ['workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof input.from === 'string' && input.from.length > 0) {
    clauses.push('frozen_at >= ?');
    params.push(input.from.slice(0, 10));
  }
  if (typeof input.to === 'string' && input.to.length > 0) {
    clauses.push('frozen_at <= ?');
    params.push(input.to.slice(0, 10));
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT id, frozen_at, location_id, status, committed_by, inventar_document_id, committed_at
         FROM stocktake_session WHERE ${clauses.join(' AND ')} ORDER BY frozen_at DESC`,
    )
    .all(...params) as LegacySessionRow[];
  return rows.map(mapLegacy);
}
