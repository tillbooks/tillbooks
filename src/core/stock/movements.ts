/**
 * D01 stock movements: the OP2 non-posting quantity ledger, plus the on-hand and low-stock read
 * models (P5). A movement records QUANTITY only, never money on the account ledger. Since K68
 * `stock_run_valuation` is REPORT-ONLY (it computes and returns the valuation but mints no journal
 * entry); the sole path inventory value reaches the books is J06 `inventory_valuation_post` (P3).
 * §H-TENANT on every query; §H-IDEMPOTENT on every write (the unique (workspace, key) index plus an
 * explicit replay).
 *
 * Quantities are integer units. `qty` is stored SIGNED: `receipt`/`return` add, `issue` subtracts,
 * `adjust` keeps the caller's sign (a stocktake shrink is negative), `transfer` writes a paired
 * issue+receipt across two locations in one transaction. On-hand may only go negative when the caller
 * passes `allowNegative` AND the workspace's J02 `allow_negative_stock` posture allows it (spec §2 D01.1
 * boundary; lg-use-two-engines: the flag narrows the posture, never widens it); otherwise a move that would drive it negative is refused with `insufficient_stock` and the
 * available quantity (P9).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { isStockReason } from './enums.js';
import type { StockReason } from './enums.js';
import { findItem, findLocation, onHandFor, itemOnHand } from './shared.js';
// J00: when a movement omits location_id, resolve the workspace default (creating the MAIN/DEFAULT
// pair on first use). Imported from the J00 module, which imports NOTHING from `../stock/`, so there
// is no cycle (spec §4 D01 compatibility).
import { resolveOrCreateDefaultLocationId } from '../inventory/defaults.js';
import {
  allowNegativeStockAt,
  balanceFor,
  guardItemMovement,
  guardLocationInbound,
  guardSiteMovement,
  inboundUnitCost,
  lotIssueWarning,
  readSerial,
  serialAlreadyInStock,
  writeMovement,
} from '../inventory/movement.js';
import type { MovementType } from '../inventory/movement.js';
import { billedGoodsWarning, projectOfMovement, sameProject } from '../inventory/projectGoods.js';
import type { ProjectStamp } from '../inventory/projectGoods.js';
import { getSetting } from '../settings/settings.js';
import { reservedForOther, reservedIsRefused, reservedRefusal } from './lotAsks.js';
import { bookToday } from '../time/day.js';
import { isCalendarDate } from '../instance/dates.js';
// D00 G3 (use-site): the item's standard bin in a warehouse, read through the one site module.
import { siteBinFor, companyDefaultWarehouse, SiteMovementRefused } from '../sales/itemSite.js';
import type { BlockWarningStamp } from '../sales/itemSite.js';

export interface StockMoveInput {
  itemId?: string;
  locationId?: string;
  toLocationId?: string;
  qty?: number;
  reason?: string;
  unitCostMinor?: number;
  movedAt?: string;
  refKind?: string;
  refId?: string;
  allowNegative?: boolean;
  idempotencyKey?: string;
  /** D01 §12: the lot and the serial number the goods carry; required where the item's tracking mode asks. */
  lotId?: string | null;
  serialId?: string | null;
  /** D299 rule 1b: override a refusing site (not kept, purchase block refuse) for this inbound move once, with a reason. */
  overrideBlock?: boolean | null;
  overrideReason?: string | null;
  /** J02 US-J02.9: the job, its phase, and the reason a project on hold or closed asks for. */
  projectId?: string | null;
  phaseId?: string | null;
  projectReason?: string | null;
}

export interface MovementRow {
  id: string;
  itemId: string;
  locationId: string;
  qty: number;
  reason: StockReason;
  unitCostMinor: number | null;
  movedAt: string;
  projectId?: string;
  phaseId?: string;
}

function mapMovement(r: {
  id: string;
  item_id: string;
  location_id: string;
  qty: number;
  reason: string;
  unit_cost_minor: number | null;
  moved_at: string;
  project_id: string | null;
  phase_id: string | null;
}): MovementRow {
  return {
    id: r.id,
    itemId: r.item_id,
    locationId: r.location_id,
    qty: r.qty,
    reason: r.reason as StockReason,
    unitCostMinor: r.unit_cost_minor,
    movedAt: r.moved_at,
    ...(r.project_id === null ? {} : { projectId: r.project_id }),
    ...(r.phase_id === null ? {} : { phaseId: r.phase_id }),
  };
}

function movementByKey(ctx: WorkspaceContext, key: string): MovementRow | undefined {
  const row = ctx.store.db
    .prepare(
      'SELECT id, item_id, location_id, qty, reason, unit_cost_minor, moved_at, project_id, phase_id FROM stock_movement WHERE workspace_id = ? AND idempotency_key = ?',
    )
    .get(ctx.workspaceId, key) as
    | { id: string; item_id: string; location_id: string; qty: number; reason: string; unit_cost_minor: number | null; moved_at: string; project_id: string | null; phase_id: string | null }
    | undefined;
  return row === undefined ? undefined : mapMovement(row);
}

/** J02's type of a D01 row, from its reason and sign (the rule J02's `mapMovement` reads an older row by). */
function movementTypeOf(reason: StockReason, qty: number): MovementType {
  if (reason === 'transfer') return qty >= 0 ? 'transfer_in' : 'transfer_out';
  return reason === 'adjust' ? 'adjustment' : reason;
}

/**
 * D01's way to the ONE row insert (spec §7: stocktake mints movements through here too, no direct insert). Callers
 * validate and guard first. D01 §12: the row itself is written by J02's `writeMovement`, so it names its type, its
 * person and, where the caller named one, its lot and serial; the site rule (D299) is judged there as well.
 */
export function insertMovement(
  ctx: WorkspaceContext,
  m: {
    itemId: string;
    locationId: string;
    qty: number;
    reason: StockReason;
    unitCostMinor: number | null;
    movedAt: string;
    refKind: string | null;
    refId: string | null;
    idempotencyKey: string;
    lotId?: string | null;
    serialId?: string | null;
    /** What binds the two legs of a transfer; null on every other row. */
    transferGroupId?: string | null;
    /** D01 §11: the issue a cancelling return names. Only `recordStockMove`'s engine option sets it. */
    refMovementId?: string | null;
    description?: string | null;
    /** D299 rule 1b, engine-only: the override `guardSiteMovement` granted to this row; recorded once on insert. */
    siteOverride?: BlockWarningStamp | null;
    /** US-J02.9, engine-only: the job `projectOfMovement` judged. */
    project?: ProjectStamp | null;
  },
): MovementRow {
  const row = writeMovement(ctx, {
    itemId: m.itemId,
    locationId: m.locationId,
    lotId: m.lotId ?? null,
    serialId: m.serialId ?? null,
    qty: m.qty,
    movementType: movementTypeOf(m.reason, m.qty),
    unitCostMinor: m.unitCostMinor,
    costAmountMinor: null,
    refMovementId: m.refMovementId ?? null,
    effectiveDate: m.movedAt,
    sourceDocumentType: m.refKind,
    sourceDocumentId: m.refId,
    transferGroupId: m.transferGroupId ?? null,
    description: m.description ?? null,
    idempotencyKey: m.idempotencyKey,
    siteOverride: m.siteOverride ?? null,
    project: m.project ?? null,
  });
  return {
    id: row.id,
    itemId: row.itemId,
    locationId: row.locationId,
    qty: row.qty,
    reason: m.reason,
    unitCostMinor: row.unitCostMinor,
    movedAt: row.effectiveDate,
    ...(row.projectId === undefined ? {} : { projectId: row.projectId }),
    ...(row.phaseId === undefined ? {} : { phaseId: row.phaseId }),
  };
}

/** Did this net change to an item's total on-hand cross the reorder point from above to at/below it? */
function crossedReorder(reorder: number | null, before: number, after: number): boolean {
  return reorder !== null && before > reorder && after <= reorder;
}

/**
 * K1: is the movement a key already holds the one this call asked for? Item, location, reason, the
 * signed quantity the reason implies (a transfer's first leg is the outbound one), and the reference.
 */
function sameStockMove(
  ctx: WorkspaceContext,
  found: MovementRow,
  asked: { itemId: string; locationId: string; reason: StockReason; qty: number; refKind: string | null; refId: string | null; lotId: string | null; serialId: string | null },
): boolean {
  const signed =
    asked.reason === 'transfer' || asked.reason === 'issue'
      ? -Math.abs(asked.qty)
      : asked.reason === 'receipt' || asked.reason === 'return'
        ? Math.abs(asked.qty)
        : asked.qty;
  const ref = ctx.store.db
    .prepare('SELECT ref_kind, ref_id, lot_id, serial_id FROM stock_movement WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, found.id) as { ref_kind: string | null; ref_id: string | null; lot_id: string | null; serial_id: string | null } | undefined;
  return (
    found.itemId === asked.itemId &&
    found.locationId === asked.locationId &&
    found.reason === asked.reason &&
    found.qty === signed &&
    (ref?.ref_kind ?? null) === asked.refKind &&
    (ref?.ref_id ?? null) === asked.refId &&
    (ref?.lot_id ?? null) === asked.lotId &&
    (ref?.serial_id ?? null) === asked.serialId
  );
}

/**
 * Engine-only options, never reachable from a verb (the `stock_move` handler passes one argument).
 * `cancelsMovementId` (D01 §11, round 3 re-cut, 25.11.2026): only for `reason: 'return'`. The return CANCELS
 * the named issue instead of being a new receipt: it writes the link into `ref_movement_id`, books
 * `unit_cost_minor` NULL and takes no cost snapshot (never refused `missing_cost`), and J03 reads the two rows as
 * a cancelling pair. Guarded before the insert: the issue exists in this workspace (§H-TENANT), is an outbound,
 * non-transfer movement of the same item, location, lot and serial dated on or before this return, and its
 * linked returns plus this one do not exceed its quantity (else `already_cancelled`).
 */
export interface StockMoveOptions {
  cancelsMovementId?: string;
  /** Engine-only: a text for the movement's `description` (round 4: the audited reason of a reversal override). */
  description?: string;
  /** Engine-only: the delivery note judged goods named for other orders already, for all its lines together. */
  reservedLotJudged?: true;
}

/** D01 §11: why the named issue cannot be cancelled by this return, or undefined when it can. */
function guardCancellation(
  ctx: WorkspaceContext,
  issueId: string,
  ret: { itemId: string; locationId: string; qty: number; movedAt: string; lotId: string | null; serialId: string | null },
): Result | undefined {
  const issue = ctx.store.db
    .prepare(
      `SELECT id, item_id, location_id, qty, reason, movement_type, moved_at, lot_id, serial_id
         FROM stock_movement WHERE workspace_id = ? AND id = ?`,
    )
    .get(ctx.workspaceId, issueId) as
    | { id: string; item_id: string; location_id: string; qty: number; reason: string; movement_type: string | null; moved_at: string; lot_id: string | null; serial_id: string | null }
    | undefined;
  if (issue === undefined) return err('not_found', { cancelsMovementId: issueId });
  const type = issue.movement_type ?? issue.reason;
  const outbound = issue.qty < 0 && type !== 'transfer' && type !== 'transfer_out' && type !== 'transfer_in' && type !== 'landed_cost';
  if (!outbound || issue.item_id !== ret.itemId || issue.location_id !== ret.locationId || issue.lot_id !== ret.lotId || issue.serial_id !== ret.serialId || issue.moved_at > ret.movedAt) {
    return err('invalid_input', {
      field: 'cancelsMovementId',
      cancelsMovementId: issueId,
      reason: 'a cancelling return names an earlier outbound movement of the same item, location, lot and serial number',
    });
  }
  const linked = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(qty), 0) AS q FROM stock_movement
        WHERE workspace_id = ? AND ref_movement_id = ? AND reason = 'return' AND qty > 0`,
    )
    .get(ctx.workspaceId, issueId) as { q: number };
  if (linked.q + ret.qty > -issue.qty) {
    return err('already_cancelled', { cancelsMovementId: issueId, issuedQty: -issue.qty, cancelledQty: linked.q, qty: ret.qty });
  }
  return undefined;
}

/** The lot and serial of the issue a return cancels (§H-TENANT); undefined when there is no such row. */
function trackingOf(ctx: WorkspaceContext, movementId: string): { lotId: string | null; serialId: string | null } | undefined {
  return ctx.store.db
    .prepare('SELECT lot_id AS lotId, serial_id AS serialId FROM stock_movement WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, movementId) as { lotId: string | null; serialId: string | null } | undefined;
}

/** The lot and serial a refusal names, only when the caller named one (an untracked item's refusal is unchanged). */
function named(lotId: string | null, serialId: string | null): Record<string, string> {
  return { ...(lotId === null ? {} : { lotId }), ...(serialId === null ? {} : { serialId }) };
}

/** The `warnings` field of an answer, absent when there is nothing to say. */
function warningsOf(...all: unknown[]): { warnings?: unknown[] } {
  const said = all.filter((w) => w !== null);
  return said.length === 0 ? {} : { warnings: said };
}

export function recordStockMove(ctx: WorkspaceContext, input: StockMoveInput, options: StockMoveOptions = {}): Result {
  // ONE IMMEDIATE TRANSACTION (critic R2-4). A movement writes `qty` and `unit_cost_minor`, a
  // transfer writes two movements, and the default location may be provisioned first. As bare
  // autocommit statements each could wait out a newer TILL's migration lock in the busy handler and
  // then land in the migrated book, where no check saw it, and a transfer could stop after its first
  // leg. Under `store.tx` the marker is read under the write lock first and everything commits
  // together.
  try {
    return ctx.store.tx(() => recordStockMoveUnderLock(ctx, input, options));
  } catch (e) {
    // The one writer's site backstop: the transaction rolled back, the refusal is answered by name.
    if (e instanceof SiteMovementRefused) return e.result;
    throw e;
  }
}

function recordStockMoveUnderLock(ctx: WorkspaceContext, input: StockMoveInput, options: StockMoveOptions): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;

  if (!isStockReason(input.reason)) return err('invalid_reason', { reason: input.reason });
  const reason = input.reason;
  if (typeof input.qty !== 'number' || !Number.isInteger(input.qty) || input.qty === 0) {
    return err('invalid_qty', { qty: input.qty });
  }
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  if (input.unitCostMinor !== undefined && (!Number.isInteger(input.unitCostMinor) || input.unitCostMinor < 0)) {
    return err('invalid_input', { field: 'unitCostMinor' });
  }

  const item = findItem(ctx, input.itemId);
  if (item === undefined) return err('not_found', { itemId: input.itemId });
  // J00 (spec §4): location_id is now OPTIONAL. An omitted id resolves to the workspace default
  // location (provisioning MAIN/DEFAULT on first use), so a single-location caller never supplies one;
  // an explicit id passes straight through and is validated exactly as before.
  // D00 G3 (use-site, US-D00.45, .46): an omitted location falls back to the company's default warehouse, and while
  // `items.site_records` is on the item's row there names the standard bin the line takes; off, or no bin: as before.
  const omitted = input.locationId === undefined || input.locationId === null || input.locationId === '';
  const resolvedLocationId =
    (omitted ? siteBinFor(ctx, item.id, { warehouseId: companyDefaultWarehouse(ctx) }) : null) ??
    resolveOrCreateDefaultLocationId(ctx, input.locationId);
  const location = findLocation(ctx, resolvedLocationId);
  if (location === undefined) return err('not_found', { locationId: input.locationId });

  const movedAt = String(input.movedAt ?? bookToday(ctx)).slice(0, 10);
  const unitCostMinor = input.unitCostMinor ?? null;
  const refKind = input.refKind ?? null;
  const refId = input.refId ?? null;
  // D01 §12: a return that cancels an issue (§11) puts back what left, so it takes over that issue's lot and serial.
  const cancelled = options.cancelsMovementId === undefined ? undefined : trackingOf(ctx, options.cancelsMovementId);
  const lotId = input.lotId ?? cancelled?.lotId ?? null;
  const serialId = input.serialId ?? cancelled?.serialId ?? null;
  if (serialId !== null && Math.abs(input.qty) !== 1) return err('invalid_qty', { qty: input.qty, reason: 'serial_is_unit_of_one' });
  // lg-use-two-engines: the caller's flag can only NARROW the workspace posture (J02's
  // `allow_negative_stock`, default off), never widen it. A caller asking for negative stock in a
  // workspace that refuses it is refused `insufficient_stock`, as `inventory_move` would be.
  // D00 G3 (ort-negative): the posture is the item's at this location (its warehouse row when the keys are on).
  const allowNegative = input.allowNegative === true && allowNegativeStockAt(ctx, item.id, location.id);

  // §H-IDEMPOTENT: a replay of the same key returns the original movement(s), never a second row.
  const replay = movementByKey(ctx, input.idempotencyKey);
  if (replay !== undefined && !(sameStockMove(ctx, replay, { itemId: item.id, locationId: location.id, reason, qty: input.qty, refKind, refId, lotId, serialId }) && sameProject(replay, input))) {
    // K1 (04.10.2026): the key is the replay identity, and composites (delivery notes, goods receipts)
    // move stock under keys DERIVED from their own key. A movement written first under such a key
    // through the public `stock_move` / `inventory_move` verbs (another item, another quantity) used to
    // be handed back as the composite's own. A key reused for a DIFFERENT movement is refused by name.
    return err('idempotency_key_conflict', {
      idempotencyKey: input.idempotencyKey,
      movementId: replay.id,
      reason: 'this key already recorded a different movement; a retry must repeat the same movement',
    });
  }
  if (replay !== undefined) {
    // Same field ORDER and values as the fresh success below, so a replay is byte-identical (the
    // conformance double-call diffs the serialised result). A replay never re-emits a low-stock
    // crossing: the occurrence fired on the first call only.
    return ok({
      movements: [replay],
      onHand: onHandFor(ctx, item.id, replay.locationId),
      itemOnHand: itemOnHand(ctx, item.id),
      lowStockReachedItemId: null,
      // `stock.expired_lot`: judged by the movement's own date only, as J02's replay does.
      ...warningsOf(lotIssueWarning(ctx, reason, lotId, replay.movedAt, { byDateOnly: true }), billedGoodsWarning(ctx, replay)),
    });
  }

  // Lager lg-use-two-engines (24.11.2026): J02's own item guards, called rather than copied, so a D01
  // movement is refused exactly where an `inventory_move` would be: a non-stockable item
  // (item_not_stockable), a lot or serial item whose lot or serial is not named (lot_required,
  // serial_required), and a lot or serial of another item (D01 §12). AFTER the replay (critic minor, 24.11.2026: a retry of a movement
  // booked before the item's mode changed still answers its original row, as J02 does) and before any
  // write.
  const itemGuard = guardItemMovement(ctx, item.id, lotId, serialId);
  if (itemGuard !== undefined) return itemGuard;
  // A movement is never changed: a text that is no day would stay in the book and stand after every real one.
  if (!isCalendarDate(movedAt)) return err('invalid_input', { field: 'movedAt' });

  // §H-PERIOD, before any mint: the movement is dated `movedAt`, and on-hand as-of a sealed date is a
  // statutory Bestandesnachweis (OR 958c), so a `stock_movement` may not be written into a locked or
  // sealed period. This sits AFTER the idempotency replay (a replay of an action taken while the period
  // was open must still return its original rows) and BEFORE any insert, so a refusal mints ZERO rows.
  // Same guard, same structured `period_locked` refusal, as the inventory path (spec §7). Covers every
  // caller of this verb: a direct stock.move, D02 goods-receipt and D03 delivery all route through here.
  const periodOpen = ctx.periods.assertOpen(movedAt);
  if (!periodOpen.ok) return periodOpen;

  // J02 US-J02.9: goods for a job, judged by the one rule both engines share; goods that come back undo their issue.
  const job = projectOfMovement(ctx, input, {
    itemId: item.id, locationId: location.id, lotId, serialId, qty: reason === 'issue' ? -Math.abs(input.qty) : Math.abs(input.qty),
    movementType: reason, unitCostMinor, day: movedAt,
  });
  if ('refusal' in job) return job.refusal;
  const cancels = options.cancelsMovementId ?? job.cancels ?? undefined;

  // D00 G3 (US-D00.44, .46; D299): J02's site judge, called rather than copied, once per leg with the
  // signed quantity the row will carry. After the replay and before any write; the one writer judges again.
  // D299: the facts are the row; the reversal link is the engine option `cancelsMovementId`, never `refKind` / `refId`.
  const ask = { overrideBlock: input.overrideBlock, overrideReason: input.overrideReason };
  const siteOf = (locationId: string, qty: number) =>
    guardSiteMovement(
      ctx,
      { itemId: item.id, locationId, qty, reversesMovementId: reason === 'return' && qty > 0 ? cancels ?? null : null },
      qty > 0 ? ask : {},
    );

  const beforeItemTotal = itemOnHand(ctx, item.id);

  if (reason === 'transfer') {
    const dest = findLocation(ctx, input.toLocationId);
    if (dest === undefined) return err('not_found', { toLocationId: input.toLocationId });
    if (dest.id === location.id) return err('invalid_input', { field: 'toLocationId', reason: 'same location' });
    const destArchived = guardLocationInbound(ctx, dest.id);
    if (destArchived !== undefined) return destArchived;
    const magnitude = Math.abs(input.qty);
    const sourceOnHand = balanceFor(ctx, { itemId: item.id, locationId: location.id, lotId, serialId });
    if (!allowNegative && sourceOnHand - magnitude < 0) {
      return err('insufficient_stock', { itemId: item.id, locationId: location.id, ...named(lotId, serialId), available: sourceOnHand });
    }
    const outSite = siteOf(location.id, -magnitude);
    if ('refusal' in outSite) return outSite.refusal;
    const inSite = siteOf(dest.id, magnitude);
    if ('refusal' in inSite) return inSite.refusal;
    const transferWarnings = [outSite, inSite].flatMap((v) => (v.warning !== null ? [v.warning] : []));
    const transferGroupId = ctx.ids.next('xfer');
    const out = insertMovement(ctx, {
      itemId: item.id,
      locationId: location.id,
      qty: -magnitude,
      reason,
      unitCostMinor,
      movedAt,
      refKind,
      refId,
      lotId,
      serialId,
      transferGroupId,
      idempotencyKey: input.idempotencyKey,
    });
    // The incoming leg carries the caller's cost (normally none): its value is the out leg's layer
    // cost, which J03 (the one calculator D01's report also asks) reads off the pair by moving the
    // consumed layers, never the item's cost price at read time (critic M2, re-critic round 2).
    const into = insertMovement(ctx, {
      itemId: item.id,
      locationId: dest.id,
      qty: magnitude,
      reason,
      unitCostMinor,
      movedAt,
      refKind,
      refId,
      lotId,
      serialId,
      transferGroupId,
      idempotencyKey: `${input.idempotencyKey}#in`,
      siteOverride: inSite.override,
    });
    // A transfer nets zero on the item's TOTAL on-hand, so it never crosses the reorder point.
    return ok({
      movements: [out, into],
      onHand: onHandFor(ctx, item.id, location.id),
      itemOnHand: beforeItemTotal,
      lowStockReachedItemId: null,
      ...(transferWarnings.length > 0 ? { warnings: transferWarnings } : {}),
    });
  }

  // A single-leg move. The stored sign is derived from the reason so the caller's magnitude means
  // what they said; `adjust` alone keeps the sign it was given (a stocktake shrink is negative).
  let signed: number;
  if (reason === 'issue') signed = -Math.abs(input.qty);
  else if (reason === 'receipt' || reason === 'return') signed = Math.abs(input.qty);
  else signed = input.qty; // adjust

  if (!allowNegative && signed < 0) {
    const onHand = balanceFor(ctx, { itemId: item.id, locationId: location.id, lotId, serialId });
    if (onHand + signed < 0) {
      return err('insufficient_stock', { itemId: item.id, locationId: location.id, ...named(lotId, serialId), available: onHand });
    }
  }

  // lg-use-cost-snapshot: J02's one cost snapshot. An inbound move that names no cost stores the item's
  // cost price now (D01 valuation used to read it at report time), or is refused under
  // stock.missing_cost=refuse. Before the insert, so a refusal mints nothing.
  if (signed > 0) {
    const archived = guardLocationInbound(ctx, location.id);
    if (archived !== undefined) return archived;
  }
  // D01 §12, J02's two tracking rules: a unit already on the shelf is not received twice, and an expired or held lot is
  // not issued without a word (`stock.expired_lot`).
  if (serialId !== null && signed > 0) {
    const serial = readSerial(ctx, serialId);
    const held = serial === undefined ? undefined : serialAlreadyInStock(ctx, serial, signed, location.id);
    if (held !== undefined) return held;
  }
  const lotWarning = lotIssueWarning(ctx, reason, lotId, movedAt);
  if (lotWarning !== null && getSetting<string>(ctx, 'stock.expired_lot') === 'block') {
    return err(lotWarning.code, { lotId: lotWarning.lotId, expiryDate: lotWarning.expiryDate, status: lotWarning.status, effectiveDate: movedAt });
  }
  const reserved = reason === 'issue' && options.reservedLotJudged !== true ? reservedForOther(ctx, [{ lotId, units: Math.abs(signed) }], null)[0] : undefined;
  if (reserved !== undefined && reservedIsRefused(ctx)) return reservedRefusal(reserved);
  if (cancels !== undefined) {
    if (reason !== 'return') return err('invalid_input', { field: 'cancelsMovementId', reason: 'only a return cancels an issue' });
    const refused = guardCancellation(ctx, cancels, { itemId: item.id, locationId: location.id, qty: signed, movedAt, lotId, serialId });
    if (refused !== undefined) return refused;
  }
  const site = siteOf(location.id, signed);
  if ('refusal' in site) return site.refusal;
  let bookedUnitCost = cancels !== undefined ? null : unitCostMinor;
  if (signed > 0 && cancels === undefined) {
    const cost = inboundUnitCost(ctx, item.id, unitCostMinor);
    if (!cost.ok) return cost.err;
    bookedUnitCost = cost.unitCostMinor;
  }

  const movement = insertMovement(ctx, {
    itemId: item.id,
    locationId: location.id,
    qty: signed,
    reason,
    unitCostMinor: bookedUnitCost,
    movedAt,
    refKind,
    refId,
    lotId,
    serialId,
    idempotencyKey: input.idempotencyKey,
    refMovementId: cancels ?? null,
    description: options.description ?? null,
    siteOverride: site.override,
    project: job.stamp,
  });

  const afterItemTotal = beforeItemTotal + signed;
  const crossing = crossedReorder(item.reorder_point_qty, beforeItemTotal, afterItemTotal);
  return ok({
    movements: [movement],
    onHand: onHandFor(ctx, item.id, location.id),
    itemOnHand: afterItemTotal,
    // The null-collapse the automation registry relies on (events.ts): the low-stock event's
    // occurrence id is present ONLY on a downward crossing, so a move that does not cross emits nothing.
    lowStockReachedItemId: crossing ? item.id : null,
    ...warningsOf(lotWarning, reserved ?? null, site.warning, billedGoodsWarning(ctx, movement)),
  });
}

/** The on-hand read model (P5): one row per item x location that has ever moved, plus the pickers. */
export function stockOnHand(ctx: WorkspaceContext, input: { itemId?: string; locationId?: string; asOf?: string }): Result {
  const asOf = typeof input.asOf === 'string' ? input.asOf.slice(0, 10) : undefined;
  const clauses: string[] = ['m.workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof input.itemId === 'string' && input.itemId.length > 0) {
    clauses.push('m.item_id = ?');
    params.push(input.itemId);
  }
  if (typeof input.locationId === 'string' && input.locationId.length > 0) {
    clauses.push('m.location_id = ?');
    params.push(input.locationId);
  }
  if (asOf !== undefined) {
    clauses.push('m.moved_at <= ?');
    params.push(asOf);
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT m.item_id AS itemId, i.name AS itemName, m.location_id AS locationId, l.name AS locationName,
              COALESCE(SUM(m.qty), 0) AS onHand
         FROM stock_movement m
         JOIN item i ON i.id = m.item_id
         JOIN stock_location l ON l.id = m.location_id
        WHERE ${clauses.join(' AND ')}
        GROUP BY m.item_id, m.location_id
        ORDER BY i.name, l.name`,
    )
    .all(...params) as { itemId: string; itemName: string; locationId: string; locationName: string; onHand: number }[];

  const locations = ctx.store.db
    .prepare('SELECT id, name, type, archived FROM stock_location WHERE workspace_id = ? AND archived = 0 ORDER BY name')
    .all(ctx.workspaceId) as { id: string; name: string; type: string | null; archived: number }[];

  const trackedItems = ctx.store.db
    .prepare('SELECT id, name FROM item WHERE workspace_id = ? AND track_stock = 1 ORDER BY name')
    .all(ctx.workspaceId) as { id: string; name: string }[];

  return ok({
    rows,
    locations: locations.map((l) => ({ id: l.id, name: l.name, type: l.type, archived: l.archived === 1 })),
    items: trackedItems,
  });
}

/** Items at or below their D00 reorder point (spec §2 D01.3). Empty is not an error. */
export function lowStockList(ctx: WorkspaceContext): Result {
  const rows = ctx.store.db
    .prepare(
      `SELECT i.id AS itemId, i.name AS itemName, i.reorder_point_qty AS reorderPoint,
              COALESCE((SELECT SUM(qty) FROM stock_movement m WHERE m.workspace_id = i.workspace_id AND m.item_id = i.id), 0) AS onHand
         FROM item i
        WHERE i.workspace_id = ? AND i.track_stock = 1 AND i.reorder_point_qty IS NOT NULL
        ORDER BY i.name`,
    )
    .all(ctx.workspaceId) as { itemId: string; itemName: string; reorderPoint: number; onHand: number }[];
  const low = rows.filter((r) => r.onHand <= r.reorderPoint);
  return ok({ items: low });
}
