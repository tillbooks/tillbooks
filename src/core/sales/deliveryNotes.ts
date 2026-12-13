/**
 * D03, delivery notes (Lieferscheine): the shipment half of the order -> delivery -> invoice chain
 * (spec §4). Owns `delivery_note_create` / `delivery_note_issue` / `delivery_note_render`; shares the
 * order helpers exported by `salesOrders.ts`.
 *
 * THE STOCK DISCIPLINE, stated where it is enforced:
 *  - EVERY ISSUE MOVEMENT IS MINTED THROUGH D01 `recordStockMove` (OP2). D03 never writes
 *    `stock_movement` itself; it stores the `stock_movement_id` D01 returns. A cancel/return comes
 *    back through an explicit D01 `return` movement, never a destructive edit (§H-AUDIT).
 *  - IDEMPOTENT ISSUE. A per-line stock-move key derived from the issue's idempotency key means a
 *    retry double-issues NOTHING: D01 replays the original movement, and the note's own idempotency
 *    replay returns the first result. Stock leaves the shelf exactly once.
 *  - ATOMIC ISSUE. The whole note issues in ONE transaction. Over-delivery and insufficient stock are
 *    pre-checked as pure reads BEFORE any write (so a refused issue leaves the row count UNCHANGED),
 *    and a D01 refusal under a race THROWS to roll the transaction back: no half-issued note, no
 *    orphan movement, and nothing memoised against the caller's key.
 *
 * THE LIEFERSCHEIN IS A BELEG, NOT A TAXABLE DOCUMENT (spec §3). `delivery_note_render` produces the
 * PDF as a LOCAL artifact (OP4, mirrors D02 `po_send`: the OSS core renders and files, then STOPS),
 * files it in E00 under `entity_kind:'delivery_note'`, and locks OR 958f retention off the shipment
 * date. The PDF carries NO VAT statement: MWST arises only on the A11 invoice.
 */

import { readSendAttempt, sendWithAttempt } from './sendAttempt.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import {
  readOrder,
  readLines,
  orderView,
  applyDerivedStatus,
  nextNumber,
  today,
  lineIsStockTracked,
  SalesOrderAbort,
  auditedReason,
  orderHoldRefusal,
} from './salesOrders.js';
import { bookToday, bookYearOf } from '../time/day.js';
import { issuedQty, refreshOrderLines, invoicingPolicy } from './orderInvoiceLink.js';
import type { SoLineRow, SalesOrderRow } from './salesOrders.js';
import { recordStockMove } from '../stock/movements.js';
import { guardItemMovement } from '../inventory/movement.js';
import { findLocation, onHandFor, itemOnHand } from '../stock/shared.js';
import { uploadFile, linkFile, setFileRetention, getFileContent } from '../files/index.js';
import { statutoryRetentionUntil } from '../files/retention.js';
import { buildMinimalPdf, pdfEscape, autoSendEnabled, configuredRelayMode } from './invoice.js';
import { recordDispatch } from '../customization/dispatch.js';
import { dnCanTransition } from './salesOrderEnums.js';
import { isValidRateDate } from '../vat/rateEras.js';
import { customerLocale, orderWords, swissDate, defaultTemplateFor, swissMoney } from './orderTexts.js';
import { getSetting } from '../settings/index.js';

interface DeliveryNoteRow {
  id: string;
  workspace_id: string;
  sales_order_id: string;
  number: string;
  location_id: string | null;
  status: string;
  issued_at: string | null;
  /** D235 W0 (US-D03.12, ful-date): the ship day, the Leistungsdatum the invoice reads; NULL before the build. */
  shipped_on?: string | null;
  artifact_document_id: string | null;
  actor: string | null;
  /** D235 W1 (US-D03.27): who reversed an issued note, when and why; NULL while it stands. */
  reversed_reason?: string | null;
  reversed_at?: string | null;
  reversed_by?: string | null;
  /** D235 W4 (US-D03.29): the parcel, NULL while not recorded. */
  carrier?: string | null;
  tracking_number?: string | null;
  tracking_url?: string | null;
  packages?: number | null;
  weight_grams?: number | null;
  created_at: string;
}

/** D235 W4 (US-D03.29, ful-tracking, ful-packages): the parcel a create or an issue may record. */
export interface ShippingInput {
  carrier?: string | null;
  trackingNumber?: string | null;
  trackingUrl?: string | null;
  packages?: number | null;
  weightGrams?: number | null;
}

const SHIPPING_TEXT: readonly { field: 'carrier' | 'trackingNumber' | 'trackingUrl'; column: string; max: number }[] = [
  { field: 'carrier', column: 'carrier', max: 100 },
  { field: 'trackingNumber', column: 'tracking_number', max: 100 },
  { field: 'trackingUrl', column: 'tracking_url', max: 500 },
];

/**
 * Validate the parcel fields a call names: an absent field is left alone, null or an empty text clears it. A
 * tracking link is an http(s) address; parcels are 1 to 999, the weight 1 g to 1'000 kg in whole grams.
 */
function shippingColumns(input: ShippingInput): Result | { columns: Record<string, string | number | null> } {
  const columns: Record<string, string | number | null> = {};
  const raw = input as Record<string, unknown>;
  for (const f of SHIPPING_TEXT) {
    const v = raw[f.field];
    if (v === undefined) continue;
    if (v !== null && typeof v !== 'string') return err('invalid_input', { field: f.field, reason: 'a text' });
    const text = typeof v === 'string' ? v.trim() : '';
    if (text.length > f.max) return err('invalid_input', { field: f.field, maxLength: f.max });
    if (f.field === 'trackingUrl' && text !== '' && !/^https?:\/\/\S+$/i.test(text)) {
      return err('invalid_input', { field: 'trackingUrl', reason: 'an http or https address' });
    }
    columns[f.column] = text === '' ? null : text;
  }
  for (const [field, column, max] of [['packages', 'packages', 999], ['weightGrams', 'weight_grams', 1_000_000]] as const) {
    const v = raw[field];
    if (v === undefined) continue;
    if (v !== null && (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max)) {
      return err('invalid_input', { field, reason: `a whole number from 1 to ${max}` });
    }
    columns[column] = v as number | null;
  }
  return { columns };
}

function writeShipping(ctx: WorkspaceContext, noteId: string, columns: Record<string, string | number | null>): void {
  const names = Object.keys(columns);
  if (names.length === 0) return;
  ctx.store.db
    .prepare(`UPDATE delivery_note SET ${names.map((n) => `${n} = ?`).join(', ')} WHERE workspace_id = ? AND id = ?`)
    .run(...names.map((n) => columns[n] ?? null), ctx.workspaceId, noteId);
}

function shippingView(note: DeliveryNoteRow) {
  return {
    carrier: note.carrier ?? null,
    trackingNumber: note.tracking_number ?? null,
    trackingUrl: note.tracking_url ?? null,
    packages: note.packages ?? null,
    weightGrams: note.weight_grams ?? null,
  };
}

/** D235 W4 (US-D03.28): the workspace key and the order's own override of how an order ships. */
export const SHIP_POLICY_SETTING = 'delivery_notes.ship_policy';
export function shipPolicyOf(ctx: WorkspaceContext, order: SalesOrderRow): 'partial' | 'complete' {
  const own = order.ship_policy;
  if (own === 'partial' || own === 'complete') return own;
  return getSetting<string>(ctx, SHIP_POLICY_SETTING) === 'complete' ? 'complete' : 'partial';
}

interface DnLineRow {
  id: string;
  workspace_id: string;
  delivery_note_id: string;
  so_line_id: string;
  qty: number;
  stock_movement_id: string | null;
  created_at: string;
}

function readNote(ctx: WorkspaceContext, id: unknown): DeliveryNoteRow | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return ctx.store.db
    .prepare('SELECT * FROM delivery_note WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as DeliveryNoteRow | undefined;
}

function readDnLines(ctx: WorkspaceContext, noteId: string): DnLineRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM dn_line WHERE workspace_id = ? AND delivery_note_id = ? ORDER BY rowid')
    .all(ctx.workspaceId, noteId) as DnLineRow[];
}

function noteView(ctx: WorkspaceContext, id: string): Result {
  const note = readNote(ctx, id);
  if (note === undefined) return err('not_found', { deliveryNoteId: id });
  return ok({
    deliveryNote: {
      id: note.id,
      number: note.number,
      salesOrderId: note.sales_order_id,
      locationId: note.location_id,
      status: note.status,
      issuedAt: note.issued_at,
      shippedOn: note.shipped_on ?? note.issued_at,
      artifactDocumentId: note.artifact_document_id,
      reversed: note.reversed_at == null ? null : { reason: note.reversed_reason ?? null, at: note.reversed_at, by: note.reversed_by ?? null },
      shipping: shippingView(note),
      lines: readDnLines(ctx, id).map((l) => ({
        id: l.id,
        soLineId: l.so_line_id,
        qty: l.qty,
        stockMovementId: l.stock_movement_id,
      })),
    },
  });
}

/** The still-deliverable remainder of a line, in thousandths. */
function outstanding(line: SoLineRow): number {
  return line.qty - line.delivered_qty;
}

/**
 * US-D03.3: draft a delivery note for the stock-tracked lines of a confirmed order. With no explicit
 * `lines`, it defaults to every stock line's undelivered qty from one D01 location; an explicit line
 * may ship less (a partial). Over-delivery (`qty > outstanding`), a zero/fractional qty, or an unknown
 * so_line are all pre-checked BEFORE any write, so a refusal writes zero rows. Nothing is issued here.
 */
export function createDeliveryNote(
  ctx: WorkspaceContext,
  input: { salesOrderId?: string; locationId?: string; lines?: { soLineId: string; qty: number }[]; idempotencyKey?: string } & ShippingInput,
): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'delivery_note_create');
    if (replay !== undefined) return replay;
  }
  const order = readOrder(ctx, input.salesOrderId);
  if (order === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
  if (order.status !== 'confirmed' && order.status !== 'partially_delivered') {
    return err('invalid_transition', { from: order.status, to: 'delivery', salesOrderId: order.id });
  }
  // D235 W4 (US-D03.35, ful-hold): an order on hold is not delivered (the one hold guard, before any write).
  const held = orderHoldRefusal(ctx, order);
  if (held !== null) return held;
  const location = findLocation(ctx, input.locationId);
  if (location === undefined) return err('not_found', { locationId: input.locationId });

  const lines = readLines(ctx, order.id);
  const byId = new Map(lines.map((l) => [l.id, l]));

  // Resolve the note's lines, validating each as a pure read (no write) so an over-delivery refuses
  // with zero rows written.
  let planned: { soLineId: string; qty: number }[];
  if (Array.isArray(input.lines) && input.lines.length > 0) {
    planned = [];
    for (const [index, req] of input.lines.entries()) {
      const position = index + 1;
      const soLine = byId.get(req.soLineId);
      if (soLine === undefined) return err('unknown_line', { position, soLineId: req.soLineId });
      if (!lineIsStockTracked(ctx, soLine)) {
        return err('not_stock_tracked', { position, soLineId: req.soLineId });
      }
      const qtyErr = validateShipQty(req.qty, outstanding(soLine));
      if (qtyErr !== null) return { ...qtyErr, position } as Result;
      planned.push({ soLineId: req.soLineId, qty: req.qty });
    }
  } else {
    planned = lines
      .filter((l) => lineIsStockTracked(ctx, l) && outstanding(l) > 0)
      .map((l) => ({ soLineId: l.id, qty: outstanding(l) }));
  }
  if (planned.length === 0) return err('no_lines', { salesOrderId: order.id });
  // Critic minor (24.11.2026): a dn_line names no lot or serial, so issuing a lot or serial item is
  // refused at the movement (J02's item guard). Refused here too, by the same codes, before a draft
  // note exists that could never be issued. Row lg-use-dn-lot gives dn_line a lot and lifts this.
  for (const [index, p] of planned.entries()) {
    const soLine = byId.get(p.soLineId) as SoLineRow;
    const tracked = guardItemMovement(ctx, soLine.item_id as string, null, null);
    if (tracked !== undefined && !tracked.ok && (tracked.error === 'lot_required' || tracked.error === 'serial_required')) {
      return err(tracked.error, { position: index + 1, soLineId: p.soLineId, itemId: soLine.item_id });
    }
  }
  // D235 W4 (US-D03.28, ful-ship-policy): under `complete` (the order's own policy, else the workspace's) a note
  // ships every open stock line in full and only when the location covers all of it; `partial` (default) as today.
  if (shipPolicyOf(ctx, order) === 'complete') {
    const open = lines.filter((l) => lineIsStockTracked(ctx, l) && outstanding(l) > 0);
    const plannedQty = new Map(planned.map((p) => [p.soLineId, p.qty]));
    const short = open.filter((l) => (plannedQty.get(l.id) ?? 0) < outstanding(l)).map((l) => l.id);
    const need = new Map<string, number>();
    for (const l of open) need.set(l.item_id as string, (need.get(l.item_id as string) ?? 0) + outstanding(l) / 1000);
    const uncovered = [...need].filter(([itemId, units]) => onHandFor(ctx, itemId, location.id) < units).map(([itemId]) => itemId);
    if (short.length > 0 || uncovered.length > 0) {
      return err('incomplete_delivery', { salesOrderId: order.id, shipPolicy: 'complete', shortSoLineIds: short, uncoveredItemIds: uncovered });
    }
  }
  const shipping = shippingColumns(input);
  if ('ok' in shipping) return shipping;

  const run = (): Result => {
    // ONE read (critic r1 sweep on sales-book-day): the number year is the book's year of the row's `created_at`
    // (engine-book-day: the D03 cluster is on the book's day).
    const at = ctx.clock.now();
    const year = bookYearOf(ctx, at);
    const id = ctx.ids.next('dn');
    const number = nextNumber(ctx, 'delivery_note', year);
    ctx.store.db
      .prepare(
        `INSERT INTO delivery_note (id, workspace_id, sales_order_id, number, location_id, status, issued_at, artifact_document_id, actor, created_at)
         VALUES (?, ?, ?, ?, ?, 'draft', NULL, NULL, ?, ?)`,
      )
      .run(id, ctx.workspaceId, order.id, number, location.id, ctx.actor, at);
    const insert = ctx.store.db.prepare(
      'INSERT INTO dn_line (id, workspace_id, delivery_note_id, so_line_id, qty, stock_movement_id, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
    );
    for (const p of planned) {
      insert.run(ctx.ids.next('dnline'), ctx.workspaceId, id, p.soLineId, p.qty, at);
    }
    writeShipping(ctx, id, shipping.columns);
    return noteView(ctx, id);
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'delivery_note_create', run);
  }
  return ctx.store.tx(run);
}

/** A ship qty must be a positive whole multiple of 1000 (D01 counts integer units) within outstanding. */
function validateShipQty(qty: unknown, outstandingQty: number): Result | null {
  if (typeof qty !== 'number' || !Number.isInteger(qty) || qty <= 0 || qty % 1000 !== 0) {
    return err('invalid_qty', { qty });
  }
  if (qty > outstandingQty) return err('over_delivery', { qty, outstanding: outstandingQty });
  return null;
}

/**
 * US-D03.3/4: issue a drafted note. Mints one D01 issue movement per line through `recordStockMove`
 * (OP2), stores each `stock_movement_id`, raises `delivered_qty`, recomputes `backorder_qty`, and
 * advances the order status. Atomic: over-delivery and insufficient stock are pre-checked (zero rows
 * on refusal), and a D01 refusal under a race throws to roll the whole issue back.
 */
export function issueDeliveryNote(
  ctx: WorkspaceContext,
  input: { deliveryNoteId?: string; actor?: string; idempotencyKey?: string; shippedOn?: string } & ShippingInput,
): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'delivery_note_issue');
    if (replay !== undefined) return replay;
  }
  // D235 W0 (US-D03.12, ful-date): the ship day, the issue day unless the person names another; never after it.
  // ONE read of the issue day (the book's day): the stored `issued_at`, the movements' `moved_at` and the answer.
  const issueDay = today(ctx);
  let shippedOn = issueDay;
  if (input.shippedOn !== undefined) {
    if (typeof input.shippedOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(input.shippedOn) || !isValidRateDate(input.shippedOn)) {
      return err('invalid_input', { field: 'shippedOn', reason: 'an ISO day, YYYY-MM-DD' });
    }
    if (input.shippedOn > shippedOn) return err('invalid_input', { field: 'shippedOn', reason: 'after_issue_day', issueDay: shippedOn });
    shippedOn = input.shippedOn;
  }
  const note = readNote(ctx, input.deliveryNoteId);
  if (note === undefined) return err('not_found', { deliveryNoteId: input.deliveryNoteId });
  if (!dnCanTransition(note.status as 'draft' | 'issued' | 'cancelled', 'issued')) {
    return err('invalid_transition', { from: note.status, to: 'issued', deliveryNoteId: note.id });
  }
  // The parent order must still be shippable. Mirrors `createDeliveryNote`'s guard and pre-checks it
  // here as a pure read BEFORE any write or any D01 stock move (the C02 tx-atomicity trap: `ctx.store.tx`
  // rolls back only on THROW). Without this, a note whose order was cancelled while the note sat in
  // `draft` (cancel's `has_deliveries` counts only ISSUED notes) could ship stock and, via
  // `applyDerivedStatus`, resurrect a terminal `cancelled` order back to `delivered`. Refused with the
  // same `invalid_transition` code `createDeliveryNote` uses so the Studio's error copy already covers it.
  const order = readOrder(ctx, note.sales_order_id);
  if (order === undefined) return err('not_found', { salesOrderId: note.sales_order_id });
  if (order.status !== 'confirmed' && order.status !== 'partially_delivered') {
    return err('invalid_transition', { from: order.status, to: 'delivery', salesOrderId: order.id, deliveryNoteId: note.id });
  }
  // D235 W4 (US-D03.35, ful-hold): a draft note of an order put on hold is not issued until the order is released.
  const held = orderHoldRefusal(ctx, order);
  if (held !== null) return held;
  if (note.location_id === null) return err('invalid_input', { field: 'locationId', reason: 'note has no location' });

  const dnLines = readDnLines(ctx, note.id);
  if (dnLines.length === 0) return err('no_lines', { deliveryNoteId: note.id });
  const orderLines = new Map(readLines(ctx, note.sales_order_id).map((l) => [l.id, l]));

  // Pre-check: over-delivery per line and total required units per item at this location. Both are
  // pure reads, so a refusal writes zero rows (the C02 tx-atomicity trap).
  const required = new Map<string, number>(); // item_id -> units
  for (const dl of dnLines) {
    const soLine = orderLines.get(dl.so_line_id);
    if (soLine === undefined) return err('unknown_line', { soLineId: dl.so_line_id });
    const qtyErr = validateShipQty(dl.qty, outstanding(soLine));
    if (qtyErr !== null) return qtyErr;
    const itemId = soLine.item_id as string;
    required.set(itemId, (required.get(itemId) ?? 0) + dl.qty / 1000);
  }
  for (const [itemId, units] of required) {
    const available = onHandFor(ctx, itemId, note.location_id);
    if (available < units) {
      return err('insufficient_stock', { itemId, locationId: note.location_id, available, required: units });
    }
  }

  const shipping = shippingColumns(input);
  if ('ok' in shipping) return shipping;

  const key = input.idempotencyKey ?? note.id;
  const run = (): Result => {
    writeShipping(ctx, note.id, shipping.columns);
    const movements: { dnLineId: string; stockMovementId: string }[] = [];
    for (const dl of dnLines) {
      const soLine = orderLines.get(dl.so_line_id) as SoLineRow;
      const move = recordStockMove(ctx, {
        itemId: soLine.item_id as string,
        locationId: note.location_id as string,
        qty: dl.qty / 1000,
        reason: 'issue',
        refKind: 'delivery_note',
        refId: note.id,
        idempotencyKey: `${key}#${dl.id}`,
        // The movement is dated with the note's issue day, the act's one read (engine-book-day): the note, its
        // movements, the stocktake freeze and the year-end accrual are all on the book's day (critic r2 R2-S1, r3 R3-A1).
        movedAt: issueDay,
      });
      if (!move.ok) throw new SalesOrderAbort(move);
      const firstMovement = (move as unknown as { movements: { id: string }[] }).movements[0];
      if (firstMovement === undefined) throw new SalesOrderAbort(err('stock_move_no_movement', { soLineId: dl.so_line_id }));
      const movementId = firstMovement.id;
      ctx.store.db
        .prepare('UPDATE dn_line SET stock_movement_id = ? WHERE workspace_id = ? AND id = ?')
        .run(movementId, ctx.workspaceId, dl.id);
      ctx.store.db
        .prepare('UPDATE so_line SET delivered_qty = delivered_qty + ? WHERE workspace_id = ? AND id = ?')
        .run(dl.qty, ctx.workspaceId, dl.so_line_id);
      // Recompute the line's backorder against post-issue on-hand.
      const outstandingUnits = Math.floor((soLine.qty - soLine.delivered_qty - dl.qty) / 1000);
      const availableUnits = itemOnHand(ctx, soLine.item_id as string);
      const backorderUnits = Math.max(0, outstandingUnits - availableUnits);
      ctx.store.db
        .prepare('UPDATE so_line SET backorder_qty = ? WHERE workspace_id = ? AND id = ?')
        .run(backorderUnits * 1000, ctx.workspaceId, dl.so_line_id);
      movements.push({ dnLineId: dl.id, stockMovementId: movementId });
    }
    ctx.store.db
      .prepare("UPDATE delivery_note SET status = 'issued', issued_at = ?, shipped_on = ?, actor = ? WHERE workspace_id = ? AND id = ?")
      .run(issueDay, shippedOn, input.actor ?? ctx.actor, ctx.workspaceId, note.id);
    const status = applyDerivedStatus(ctx, note.sales_order_id);
    const nv = noteView(ctx, note.id);
    const ov = orderView(ctx, note.sales_order_id, issueDay);
    return ok({
      ...(nv as unknown as Record<string, unknown>),
      salesOrder: (ov as unknown as { salesOrder: unknown }).salesOrder,
      movements,
      deliveryNoteIssuedId: note.id,
      partiallyDeliveredOrderId: status === 'partially_delivered' ? note.sales_order_id : null,
      deliveredOrderId: status === 'delivered' ? note.sales_order_id : null,
    });
  };

  try {
    if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
      return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'delivery_note_issue', run);
    }
    return ctx.store.tx(run);
  } catch (e) {
    if (e instanceof SalesOrderAbort) return e.result;
    throw e;
  }
}

/** The order's own delivery address on one line (its typed lines joined), or null when it names none. */
function ownDeliveryAddress(order: SalesOrderRow | undefined): string | null {
  const raw = order?.delivery_address;
  if (typeof raw !== 'string') return null;
  const one = raw.split(/\r?\n/).map((p) => p.trim()).filter((p) => p.length > 0).join(', ');
  return one.length > 0 ? one : null;
}

export const REVERSE_AFTER_COUNT_SETTING = 'sales_orders.reverse_after_count';

/**
 * D01 §11: the committed count (a D01 Inventur or a J04 session) of the issue's item and location whose freeze
 * date is on or after the issue date, or undefined when there is none. §H-TENANT on every table.
 */
function countedSinceIssue(ctx: WorkspaceContext, issueMovementId: string): { sessionId: string; frozenAt: string } | undefined {
  const issue = ctx.store.db
    .prepare('SELECT item_id, location_id, moved_at FROM stock_movement WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, issueMovementId) as { item_id: string; location_id: string; moved_at: string } | undefined;
  if (issue === undefined) return undefined;
  const d01 = ctx.store.db
    .prepare(
      `SELECT s.id AS sessionId, s.frozen_at AS frozenAt FROM stocktake_session s
         JOIN stocktake_line l ON l.session_id = s.id AND l.workspace_id = s.workspace_id
        WHERE s.workspace_id = ? AND s.status = 'committed' AND l.item_id = ? AND l.location_id = ?
          AND substr(s.frozen_at, 1, 10) >= ?
        ORDER BY s.frozen_at DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, issue.item_id, issue.location_id, issue.moved_at.slice(0, 10)) as { sessionId: string; frozenAt: string } | undefined;
  if (d01 !== undefined) return d01;
  const j04 = ctx.store.db
    .prepare(
      `SELECT s.id AS sessionId, s.freeze_at AS frozenAt FROM cycle_count_session s
         JOIN cycle_count_line l ON l.session_id = s.id AND l.workspace_id = s.workspace_id
        WHERE s.workspace_id = ? AND s.status = 'committed' AND l.item_id = ? AND l.location_id = ?
          AND substr(s.freeze_at, 1, 10) >= ?
        ORDER BY s.freeze_at DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, issue.item_id, issue.location_id, issue.moved_at.slice(0, 10)) as { sessionId: string; frozenAt: string } | undefined;
  return j04;
}

/**
 * D235 W1 (US-D03.27, ful-reverse): take back an ISSUED Lieferschein that never left, with a required audited
 * reason. One D01 `return` movement per line through `stock.move` (OP2) CANCELS the line's issue movement (D01
 * §11: it names the issue, carries no cost, and J03 values the book as if the goods never left); the order line's delivered quantity falls by the note's; the note
 * keeps its row, its number and its filed PDF (OR 958f) and reads `reversed` ("storniert") with who, when, why.
 *
 * Refused `already_invoiced` once the quantity would fall below what ISSUED invoices bill (read through the W0
 * chokepoint, `issuedQty`): then a credit note or the parked "Retoure über den Auftrag" is the way. Under
 * `sales_orders.invoicing_policy = ordered` an invoice bills the order, not the delivery, so it does not hold a
 * delivery back. A draft invoice that held the quantity is no refusal: the issue guard then refuses it
 * `exceeds_order` until it is corrected. The order status re-derives through the chokepoint (it may fall back to
 * `confirmed`). Every refusal is a pure read before the transaction; a D01 refusal rolls the whole reversal back.
 */
export function reverseDeliveryNote(
  ctx: WorkspaceContext,
  input: { deliveryNoteId?: string; reason?: unknown; allowAfterCount?: unknown; overrideReason?: unknown; idempotencyKey?: string },
): Result {
  const key = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? input.idempotencyKey : undefined;
  if (key !== undefined) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'delivery_note_reverse');
    if (replay !== undefined) return replay;
  }
  const note = readNote(ctx, input.deliveryNoteId);
  if (note === undefined) return err('not_found', { deliveryNoteId: input.deliveryNoteId });
  if (!dnCanTransition(note.status as 'draft' | 'issued' | 'cancelled' | 'reversed', 'reversed')) {
    return err('invalid_transition', { from: note.status, to: 'reversed', deliveryNoteId: note.id });
  }
  const reason = auditedReason(input.reason);
  if (typeof reason !== 'string') return reason;
  if (note.location_id === null) return err('invalid_input', { field: 'locationId', reason: 'note has no location' });
  const dnLines = readDnLines(ctx, note.id);
  const orderLines = new Map(readLines(ctx, note.sales_order_id).map((l) => [l.id, l]));
  // The quantity this note takes back per order line (one note may carry a line once, but sum to be safe).
  const back = new Map<string, number>();
  for (const dl of dnLines) back.set(dl.so_line_id, (back.get(dl.so_line_id) ?? 0) + dl.qty);
  if (invoicingPolicy(ctx) === 'delivered') {
    for (const [soLineId, qty] of back) {
      const line = orderLines.get(soLineId);
      if (line === undefined) return err('unknown_line', { soLineId });
      const billed = issuedQty(ctx, soLineId);
      if (billed > line.delivered_qty - qty) {
        return err('already_invoiced', { deliveryNoteId: note.id, soLineId, invoicedQty: billed, deliveredQty: line.delivered_qty, reverseQty: qty });
      }
    }
  }
  // D01 §11 (round 3 re-cut, 25.11.2026): the reversal CANCELS the issue, it is not a new receipt. One return per
  // line names the issue movement it cancels (`cancelsMovementId`, the engine-only option), carries no cost of
  // its own, and J03 reads the two rows as a cancelling pair: the value is exactly the book in which the note
  // never left, under every method. A line with no linked issue movement (written before D01 linked it) is
  // refused rather than guessed.
  for (const dl of dnLines) {
    if (dl.stock_movement_id === null) return err('issue_movement_missing', { deliveryNoteId: note.id, dnLineId: dl.id });
  }
  // A committed count frozen on or after the issue date counted goods that never left and booked them as a
  // surplus; cancelling the issue would add them a second time. D172: `sales_orders.reverse_after_count` decides
  // (refuse by default), and a single case passes `allowAfterCount: true` with a required `overrideReason`, audited
  // as `override_counted_since_issue` and written onto the return movement. Booked after a count either way, the
  // answer carries the warning `counted_since_issue`.
  if (input.allowAfterCount !== undefined && typeof input.allowAfterCount !== 'boolean') {
    return err('invalid_input', { field: 'allowAfterCount' });
  }
  const override = input.allowAfterCount === true;
  let overrideReason: string | undefined;
  if (override) {
    const text = typeof input.overrideReason === 'string' ? input.overrideReason.trim() : '';
    if (text.length === 0) return err('invalid_input', { field: 'overrideReason', reason: 'required with allowAfterCount' });
    if (text.length > 500) return err('invalid_input', { field: 'overrideReason', maxLength: 500 });
    overrideReason = text;
  }
  const settingAllows = getSetting<string>(ctx, REVERSE_AFTER_COUNT_SETTING) === 'allow';
  let countedHit: { dnLineId: string; sessionId: string; frozenAt: string } | undefined;
  for (const dl of dnLines) {
    const counted = countedSinceIssue(ctx, dl.stock_movement_id as string);
    if (counted !== undefined) {
      countedHit = { dnLineId: dl.id, ...counted };
      break;
    }
  }
  if (countedHit !== undefined && !settingAllows && !override) {
    return err('counted_since_issue', {
      deliveryNoteId: note.id,
      dnLineId: countedHit.dnLineId,
      sessionId: countedHit.sessionId,
      frozenAt: countedHit.frozenAt,
      setting: REVERSE_AFTER_COUNT_SETTING,
    });
  }
  // The override is its own audited act only when it is what let the reversal through.
  const overrode = countedHit !== undefined && !settingAllows && override;

  const run = (): Result => {
    // ONE read (critic r1 sweep on sales-book-day): `reversed_at`, the override audit, the answer's day and the return
    // movements' day (engine-book-day), all cut from this instant on the book's day.
    const reversedAt = ctx.clock.now();
    const reverseDay = bookToday(ctx, reversedAt);
    const movements: { dnLineId: string; stockMovementId: string }[] = [];
    for (const dl of dnLines) {
      const soLine = orderLines.get(dl.so_line_id) as SoLineRow;
      const move = recordStockMove(
        ctx,
        {
          itemId: soLine.item_id as string,
          locationId: note.location_id as string,
          qty: dl.qty / 1000,
          reason: 'return',
          refKind: 'delivery_note',
          refId: note.id,
          idempotencyKey: `${key ?? note.id}#reverse#${dl.id}`,
          // The return is dated with `reversed_at`'s book day, the act's one read (critic r3 R3-A4).
          movedAt: reverseDay,
        },
        {
          cancelsMovementId: dl.stock_movement_id as string,
          ...(overrode ? { description: `Storniert nach Inventur: ${overrideReason as string}` } : {}),
        },
      );
      if (!move.ok) throw new SalesOrderAbort(move);
      const movementId = (move as unknown as { movements: { id: string }[] }).movements[0]?.id;
      if (movementId === undefined) throw new SalesOrderAbort(err('stock_move_no_movement', { soLineId: dl.so_line_id }));
      movements.push({ dnLineId: dl.id, stockMovementId: movementId });
      // The one linked return: the line names the whole pair (issue and its cancellation).
      ctx.store.db.prepare('UPDATE dn_line SET return_movement_id = ? WHERE workspace_id = ? AND id = ?').run(movementId, ctx.workspaceId, dl.id);
      ctx.store.db
        .prepare('UPDATE so_line SET delivered_qty = delivered_qty - ? WHERE workspace_id = ? AND id = ?')
        .run(dl.qty, ctx.workspaceId, dl.so_line_id);
    }
    ctx.store.db
      .prepare("UPDATE delivery_note SET status = 'reversed', reversed_reason = ?, reversed_at = ?, reversed_by = ? WHERE workspace_id = ? AND id = ?")
      .run(reason, reversedAt, ctx.actor, ctx.workspaceId, note.id);
    // Re-take each line's backorder against the stock now back on the shelf, then re-derive through the chokepoint.
    for (const soLineId of back.keys()) {
      const line = ctx.store.db.prepare('SELECT * FROM so_line WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, soLineId) as SoLineRow;
      const openUnits = Math.max(0, Math.floor((line.qty - line.delivered_qty) / 1000));
      const backorder = Math.max(0, openUnits - itemOnHand(ctx, line.item_id as string));
      ctx.store.db.prepare('UPDATE so_line SET backorder_qty = ? WHERE workspace_id = ? AND id = ?').run(backorder * 1000, ctx.workspaceId, soLineId);
    }
    refreshOrderLines(ctx, [...back.keys()]);
    applyDerivedStatus(ctx, note.sales_order_id);
    if (overrode) {
      ctx.audit.record({ entityKind: 'delivery_note', entityId: note.id, action: 'override_counted_since_issue', actor: ctx.actor, at: reversedAt });
    }
    const nv = noteView(ctx, note.id);
    const ov = orderView(ctx, note.sales_order_id, reverseDay);
    return ok({
      ...(nv as unknown as Record<string, unknown>),
      salesOrder: (ov as unknown as { salesOrder: unknown }).salesOrder,
      movements,
      deliveryNoteReversedId: note.id,
      ...(countedHit === undefined
        ? {}
        : {
            warnings: ['counted_since_issue'],
            countedSinceIssue: { ...countedHit, via: overrode ? 'override' : 'setting', ...(overrode ? { overrideReason } : {}) },
          }),
    });
  };
  try {
    return key !== undefined ? ctx.store.rememberIdempotent(ctx.workspaceId, key, 'delivery_note_reverse', run) : ctx.store.tx(run);
  } catch (e) {
    if (e instanceof SalesOrderAbort) return e.result;
    throw e;
  }
}

/** A one-line postal address from its parts, empty parts left out. */
function addressLine(parts: { street?: string | null | undefined; houseNo?: string | null | undefined; zip?: string | null | undefined; city?: string | null | undefined; country?: string | null | undefined }): string {
  const street = [parts.street, parts.houseNo].filter((p) => typeof p === 'string' && p.length > 0).join(' ');
  const town = [parts.zip, parts.city].filter((p) => typeof p === 'string' && p.length > 0).join(' ');
  return [street, town, parts.country ?? ''].filter((p) => p.length > 0).join(', ');
}

/**
 * D235 W2: who sends and who receives a paper of the order path (the company profile, A00, and the contact, C00),
 * shared by the Lieferschein and the Auftragsbestätigung so the two never disagree.
 */
export function orderParties(ctx: WorkspaceContext, contactId: string | null): { sender: string; recipientName: string; recipientAddress: string } {
  const ws = ctx.store.db.prepare('SELECT name, creditor_name, creditor_address FROM workspace WHERE id = ?').get(ctx.workspaceId) as
    | { name: string; creditor_name: string | null; creditor_address: string | null }
    | undefined;
  let senderAddress = '';
  if (typeof ws?.creditor_address === 'string' && ws.creditor_address.length > 0) {
    try {
      const a = JSON.parse(ws.creditor_address) as { street?: string; buildingNo?: string; zip?: string; town?: string; country?: string };
      senderAddress = addressLine({ street: a.street, houseNo: a.buildingNo, zip: a.zip, city: a.town, country: a.country });
    } catch {
      senderAddress = '';
    }
  }
  const sender = [ws?.creditor_name ?? ws?.name ?? '', senderAddress].filter((p) => p.length > 0).join(', ');
  const contact =
    contactId === null
      ? undefined
      : (ctx.store.db
          .prepare('SELECT name, address_street, address_house_no, address_zip, address_city, address_country FROM contact WHERE workspace_id = ? AND id = ?')
          .get(ctx.workspaceId, contactId) as
          | { name: string; address_street: string | null; address_house_no: string | null; address_zip: string | null; address_city: string | null; address_country: string | null }
          | undefined);
  const recipientAddress =
    contact === undefined
      ? ''
      : addressLine({ street: contact.address_street, houseNo: contact.address_house_no, zip: contact.address_zip, city: contact.address_city, country: contact.address_country });
  return { sender, recipientName: contact?.name ?? '', recipientAddress };
}

/**
 * D235 W0 (US-D03.14, slip-content): the words of the Lieferschein, in the customer's language: the sender (the
 * company profile, A00), the recipient and the delivery address (the contact, C00; a one-off delivery address
 * is US-D03.21's), the order number, the ship day `dd.mm.yyyy`, and per line the quantity with its unit, the
 * item number and the item name (D00), a free line its description. Never an internal id, never VAT.
 */
function slipLines(
  ctx: WorkspaceContext,
  note: DeliveryNoteRow,
  order: SalesOrderRow | undefined,
  dnLines: readonly { so_line_id: string; qty: number }[],
  orderLines: ReadonlyMap<string, SoLineRow>,
  columns: readonly string[] = [],
  showPrices: 'none' | 'net' = 'none',
): string[] {
  const contactId = order?.contact_id ?? null;
  const w = orderWords(customerLocale(ctx, contactId, 'delivery_note'));
  const { sender, recipientName, recipientAddress } = orderParties(ctx, contactId);
  const item = ctx.store.db.prepare('SELECT name, item_sku, unit FROM item WHERE workspace_id = ? AND id = ?');
  const shipDay = (note.shipped_on ?? note.issued_at ?? today(ctx)).slice(0, 10);
  const showSku = columns.length === 0 || columns.includes('sku');
  const showUnit = columns.length === 0 || columns.includes('unit');
  return [
    `${w.slipTitle} ${note.number}`,
    `${w.sender}: ${sender}`,
    `${w.recipient}: ${[recipientName, recipientAddress].filter((p) => p.length > 0).join(', ')}`,
    // D235 W1 (US-D03.21, ord-address, ord-po): the order's own delivery address wins over the contact's, and the
    // customer's order number is printed when the order carries one.
    `${w.deliveryAddress}: ${ownDeliveryAddress(order) ?? recipientAddress}`,
    `${w.orderNumber}: ${order?.number ?? ''}`,
    ...(typeof order?.customer_reference === 'string' && order.customer_reference !== '' ? [`${w.customerReference}: ${order.customer_reference}`] : []),
    `${w.shipDate}: ${swissDate(shipDay)}`,
    // D235 W4 (US-D03.29, ful-tracking, ful-packages): the parcel, each field only when it is filled.
    ...parcelLines(note, w),
    '',
    // D235 W2 (US-D03.31, slip-template): a G05 `delivery_note` template that lists optional columns shows only
    // those of `sku` and `unit`; one that lists none, or no template, prints the shipped columns (both).
    // D235 W4 (US-D03.31, slip-prices): under `delivery_notes.show_prices = net` the net unit price and the net
    // amount per line and a net total, in the order's currency. NEVER a VAT amount, a VAT total or "inkl. MWST": a
    // Lieferschein is a Beleg, and VAT shown on a paper is owed (MWSTG Art. 27 Abs. 2).
    [w.quantity, ...(showSku ? [w.itemNumber] : []), w.item, ...(showPrices === 'net' ? [w.unitPriceNet, w.lineNet] : [])].join(' | '),
    ...dnLines.map((dl) => {
      const soLine = orderLines.get(dl.so_line_id);
      const row =
        typeof soLine?.item_id === 'string'
          ? (item.get(ctx.workspaceId, soLine.item_id) as { name: string; item_sku: string | null; unit: string | null } | undefined)
          : undefined;
      const qty = [(dl.qty / 1000).toString(), showUnit ? (row?.unit ?? '') : ''].filter((p) => p.length > 0).join(' ');
      const name = soLine?.description ?? row?.name ?? '';
      const prices = showPrices === 'net' && soLine !== undefined ? [swissMoney(soLine.unit_price_rappen), swissMoney(slipLineNet(dl.qty, soLine))] : [];
      return [qty, ...(showSku ? [row?.item_sku ?? ''] : []), name, ...prices].join(' | ');
    }),
    ...(showPrices === 'net'
      ? [
          '',
          `${w.totalNet}: ${order?.currency ?? ''} ${swissMoney(dnLines.reduce((sum, dl) => {
            const soLine = orderLines.get(dl.so_line_id);
            return sum + (soLine === undefined ? 0 : slipLineNet(dl.qty, soLine));
          }, 0))}`,
        ]
      : []),
  ];
}

/** The net amount of a shipped quantity at its order line's net unit price (thousandths times Rappen, rounded). */
function slipLineNet(qtyMilli: number, soLine: SoLineRow): number {
  return Math.round((qtyMilli * soLine.unit_price_rappen) / 1000);
}

/** D235 W4 (US-D03.29): the parcel lines of a Lieferschein, only the fields that are filled. */
function parcelLines(note: DeliveryNoteRow, w: ReturnType<typeof orderWords>): string[] {
  const out: string[] = [];
  if (typeof note.carrier === 'string' && note.carrier !== '') out.push(`${w.carrier}: ${note.carrier}`);
  const tracking = [note.tracking_number ?? '', note.tracking_url ?? ''].filter((p) => p !== '').join(', ');
  if (tracking !== '') out.push(`${w.tracking}: ${tracking}`);
  if (typeof note.packages === 'number') out.push(`${w.packages}: ${note.packages}`);
  if (typeof note.weight_grams === 'number') out.push(`${w.weight}: ${(note.weight_grams / 1000).toFixed(3).replace(/\.?0+$/, '')} kg`);
  return out;
}

/** D235 W4 (US-D03.31, slip-prices): whether a Lieferschein prints net prices (`none` default, `net`). */
export const SHOW_PRICES_SETTING = 'delivery_notes.show_prices';

/**
 * US-D03.3: render the Lieferschein PDF for an ISSUED note (refuses a draft with `not_issued`), file
 * it in E00 (`entity_kind:'delivery_note'`) and lock OR 958f retention off the shipment date. The PDF
 * carries NO VAT statement (§3). Idempotent: an already-rendered note returns its existing
 * `artifactDocumentId`, one Beleg per note, never a duplicate E00 document.
 */
export function renderDeliveryNote(
  ctx: WorkspaceContext,
  input: { deliveryNoteId?: string; deliveryNoteIds?: unknown; idempotencyKey?: string },
): Result {
  // D235 W4 (US-D03.31, slip-bulk): a selection renders each note through the same one-note path (one Beleg per
  // note, a filed note returned as filed), and the answer lists each note's file or refusal, so one download
  // fetches them all. One refusal never stops the others.
  if (input.deliveryNoteIds !== undefined) {
    const ids = input.deliveryNoteIds;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100 || !ids.every((id) => typeof id === 'string' && id.length > 0)) {
      return err('invalid_input', { field: 'deliveryNoteIds', reason: '1 to 100 note ids' });
    }
    const unique = [...new Set(ids as string[])];
    const notes = unique.map((id) => {
      const r = renderDeliveryNote(ctx, {
        deliveryNoteId: id,
        ...(typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? { idempotencyKey: `${input.idempotencyKey}#${id}` } : {}),
      });
      return r.ok
        ? { deliveryNoteId: id, ok: true, artifactDocumentId: (r as unknown as { artifactDocumentId: string }).artifactDocumentId }
        : { deliveryNoteId: id, ok: false, error: (r as unknown as { error: string }).error };
    });
    return ok({ notes, rendered: notes.filter((n) => n.ok).length, refused: notes.filter((n) => !n.ok).length });
  }
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'delivery_note_render');
    if (replay !== undefined) return replay;
  }
  const note = readNote(ctx, input.deliveryNoteId);
  if (note === undefined) return err('not_found', { deliveryNoteId: input.deliveryNoteId });
  if (note.status !== 'issued') return err('not_issued', { deliveryNoteId: note.id, status: note.status });
  // Idempotent: one Beleg per note. A re-render returns the existing E00 document.
  if (typeof note.artifact_document_id === 'string' && note.artifact_document_id.length > 0) {
    return ok({ deliveryNote: { id: note.id, number: note.number }, artifactDocumentId: note.artifact_document_id });
  }

  const order = readOrder(ctx, note.sales_order_id);
  const dnLines = readDnLines(ctx, note.id);
  const orderLines = new Map(readLines(ctx, note.sales_order_id).map((l) => [l.id, l]));
  const shipDate = (note.issued_at ?? today(ctx)).slice(0, 10);
  // D235 W2 (US-D03.31, slip-template): the G05 kind `delivery_note` gives the footer text and the columns; with no
  // own template the shipped layout. This runs only on the FIRST render: a filed note returned above, so a later
  // template never re-renders a filed Lieferschein (OR 958f Abs. 1, GeBüV).
  const tpl = defaultTemplateFor(ctx, 'delivery_note', order?.contact_id ?? null);
  // NO VAT statement, by design (§3): a Lieferschein is a Beleg, not a taxable document.
  const showPrices = getSetting<string>(ctx, SHOW_PRICES_SETTING) === 'net' ? 'net' : 'none';
  const bodyLines = [...slipLines(ctx, note, order, dnLines, orderLines, tpl.lineItemColumns, showPrices), ...(tpl.footerLines.length > 0 ? ['', ...tpl.footerLines] : [])];
  const content = bodyLines
    .map((line, i) => `BT /F1 12 Tf 60 ${780 - i * 20} Td (${pdfEscape(line)}) Tj ET`)
    .join('\n');
  const pdf = buildMinimalPdf(content, null);
  const contentBase64 = Buffer.from(pdf, 'latin1').toString('base64');

  const run = (): Result => {
    const uploaded = uploadFile(ctx, {
      title: `Lieferschein ${note.number}`,
      filename: `${note.number}.pdf`,
      mime: 'application/pdf',
      contentBase64,
    });
    if (!uploaded.ok) throw new SalesOrderAbort(uploaded);
    const fileId = (uploaded as unknown as { file: { id: string } }).file.id;
    // `entityId` before `entityKind` on purpose: this is an E00 LINK, not an audit emission (E00's
    // own `setFileRetention` records `entity_kind: 'stored_file'` to the chain, never `delivery_note`),
    // and the Studio's audit-vocabulary scraper heuristically reads an `entityKind: '...' , ... entityId:`
    // sequence as an audit emission. Ordering entityId first keeps `delivery_note` out of that scan, so
    // the audit filter is not offered a kind that never appears in `audit_log`.
    const linked = linkFile(ctx, { fileId, entityId: note.id, entityKind: 'delivery_note' });
    if (!linked.ok) throw new SalesOrderAbort(linked);
    // OR 958f retention, counted off the shipment date, locks the Beleg against deletion before its
    // ten years run out. `delivery_note` is not an ACCOUNTING_ENTITY_KIND, so E00's link does not
    // auto-derive it: D03 sets the floor explicitly through E00's own verb.
    const retention = setFileRetention(ctx, { fileId, retentionUntil: statutoryRetentionUntil(ctx, shipDate) });
    if (!retention.ok) throw new SalesOrderAbort(retention);
    ctx.store.db
      .prepare('UPDATE delivery_note SET artifact_document_id = ? WHERE workspace_id = ? AND id = ?')
      .run(fileId, ctx.workspaceId, note.id);
    return ok({ deliveryNote: { id: note.id, number: note.number }, artifactDocumentId: fileId });
  };

  try {
    if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
      return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'delivery_note_render', run);
    }
    return ctx.store.tx(run);
  } catch (e) {
    if (e instanceof SalesOrderAbort) return e.result;
    throw e;
  }
}

/** D235 W4 (US-D03.29, ful-notify): the workspace key that offers the delivery notice (`off` default, `on`). */
export const NOTIFY_CUSTOMER_SETTING = 'delivery_notes.notify_customer';

/**
 * D235 W4 (US-D03.29, ful-notify): `delivery_note_notify`, the delivery notice for an ISSUED Lieferschein, through
 * Verkauf's send (the W2 `sales_order_send` pattern). Under `delivery_notes.notify_customer = on` only (else
 * `invalid_state`, reason `notify_off`). The same P8 confirmation (`confirmed: true` or the workspace auto-send dial,
 * else `needs_confirmation`), the same recipient rule (the explicit address, else the contact's), the same relay
 * refusals, each a G05 dispatch row. WHAT LEAVES IS EXACTLY THE FILED NOTE: it is filed through the one render path
 * first (or found filed) and its bytes are read back from E00, never re-rendered. The subject names the note and
 * the tracking number; the PDF carries the tracking link. Posts nothing. A replay under the same key transmits nothing.
 */
export function notifyDeliveryNote(
  ctx: WorkspaceContext,
  input: { deliveryNoteId?: string; email?: string; confirmed?: boolean; idempotencyKey?: string },
): Result {
  if (typeof input.deliveryNoteId !== 'string' || input.deliveryNoteId.length === 0) return err('invalid_input', { field: 'deliveryNoteId', transmitted: false });
  const scopedKey = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? JSON.stringify([input.deliveryNoteId, input.idempotencyKey]) : undefined;
  if (scopedKey !== undefined) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'delivery_note_notify');
    if (replay !== undefined) return replay;
  }
  // D235 critic m1: a prior attempt under this key reached the transport and its outcome is unknown; never retried.
  const priorAttempt = scopedKey === undefined ? undefined : readSendAttempt(ctx, 'delivery_note_notify', scopedKey);
  if (priorAttempt?.phase === 'dispatching') {
    return err('send_outcome_unknown', {
      deliveryNoteId: input.deliveryNoteId,
      transmitted: null,
      email: priorAttempt.to,
      reason: 'a prior attempt reached the transport and its outcome is unknown; resolve it by hand',
    });
  }
  const note = readNote(ctx, input.deliveryNoteId);
  if (note === undefined) return err('not_found', { deliveryNoteId: input.deliveryNoteId, transmitted: false });
  const order = readOrder(ctx, note.sales_order_id);
  const contactId = order?.contact_id ?? null;
  const locale = customerLocale(ctx, contactId, 'delivery_note');
  const w = orderWords(locale);
  const subject = [`${w.slipTitle} ${note.number}`, ...(typeof note.tracking_number === 'string' && note.tracking_number !== '' ? [`${w.tracking}: ${note.tracking_number}`] : [])].join(', ');
  const log = (outcome: string, recipient: string | null, degradeReason?: string): void =>
    recordDispatch(ctx, {
      documentKind: 'delivery_note',
      contactId,
      recipientEmail: recipient,
      channel: 'smtp',
      locale,
      subjectResolved: subject,
      bodyResolved: '',
      defaulted: true,
      outcome,
      ...(degradeReason !== undefined ? { degradeReason } : {}),
    });
  // The notice's own record, in one unit with its memoised result.
  const land = (to: string, fileId: string): Result => {
    const record = (): Result => {
      log('sent', to);
      return ok({ deliveryNote: { id: note.id, number: note.number }, transmitted: true, sentTo: to, artifactDocumentId: fileId, notifiedDeliveryNoteId: note.id });
    };
    if (scopedKey !== undefined) return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'delivery_note_notify', record);
    return ctx.store.tx(record);
  };
  // D235 re-critic MINOR 2: the mail left under this key but its record did not land. Land it, mail nothing,
  // before every guard about sending (the send_invoice reconciliation).
  // It runs before the notify setting and the note's state: the mail is out, so its record lands whatever they say now.
  if (priorAttempt?.phase === 'transmitted' && priorAttempt.artifactDocumentId !== undefined) return land(priorAttempt.to, priorAttempt.artifactDocumentId);
  if (getSetting<string>(ctx, NOTIFY_CUSTOMER_SETTING) !== 'on') return err('invalid_state', { reason: 'notify_off', setting: NOTIFY_CUSTOMER_SETTING, transmitted: false });
  if (note.status !== 'issued') return err('not_issued', { deliveryNoteId: note.id, status: note.status, transmitted: false });
  if (!autoSendEnabled(ctx) && input.confirmed !== true) {
    return err('needs_confirmation', { deliveryNoteId: note.id, transmitted: false, reason: 'outbound_send_requires_confirmation' });
  }
  let email = typeof input.email === 'string' && input.email.trim() !== '' ? input.email.trim() : null;
  if (email === null && contactId !== null) {
    const contact = ctx.store.db.prepare('SELECT email FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, contactId) as { email: string | null } | undefined;
    email = typeof contact?.email === 'string' && contact.email.length > 0 ? contact.email : null;
  }
  if (email === null) {
    log('degraded', null, 'needs_customer_email');
    return err('needs_customer_email', { deliveryNoteId: note.id, transmitted: false });
  }
  const relay = ctx.emailRelay;
  if (relay === undefined) {
    const configured = configuredRelayMode(ctx);
    log('degraded', email, configured === null ? 'needs_email_config' : 'needs_email_transport');
    return configured === null
      ? err('needs_email_config', { deliveryNoteId: note.id, email, transmitted: false })
      : err('needs_email_transport', { deliveryNoteId: note.id, email, transmitted: false, configured });
  }
  // File (or find) the Lieferschein through the one render path BEFORE the transport, then send its filed bytes.
  // D235 m1: the filing never marks an approval's act as run, as send_invoice's render marks nothing (see sendSalesOrder).
  const filed = ctx.store.withoutCommitMark(() => renderDeliveryNote(ctx, { deliveryNoteId: note.id }));
  if (!filed.ok) return { ...filed, transmitted: false };
  const fileId = (filed as unknown as { artifactDocumentId: string }).artifactDocumentId;
  const stored = getFileContent(ctx, { fileId });
  const pdfBase64 = stored.ok ? (stored as unknown as { contentBase64?: unknown }).contentBase64 : undefined;
  if (typeof pdfBase64 !== 'string') return err('not_found', { deliveryNoteId: note.id, artifactDocumentId: fileId, reason: 'the filed Lieferschein could not be read', transmitted: false });
  const to = email;
  // D235 critic m1: the intent is committed before the transport (the send_invoice pattern).
  const sent = sendWithAttempt(ctx, 'delivery_note_notify', scopedKey, to, () => relay.send({ to, subject, pdfBase64 }), fileId);
  if (!sent.ok) {
    log('failed', to, sent.reason);
    return err('email_send_failed', { deliveryNoteId: note.id, transmitted: false, reason: sent.reason });
  }
  return land(to, fileId);
}
