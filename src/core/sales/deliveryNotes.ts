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

import { judgePostedCancel } from '../automation/cancelPostedFire.js';
import { cancelRefused } from '../access/secondPerson.js';
import { lotDay, lotDayKindOf } from '../inventory/lotDay.js';
import { printedItemText } from './lineStamp.js';
import { percent, sheetWords, unitWord } from './sheet/words.js';
import { paperDiscountOf, plainPriceCells } from './discountOnPaper.js';
import { showDiscountOf } from './lineDiscount.js';
import { stampedStockMilli } from './itemUnits.js';
import { landMail, mailPaper, readSendAttempt } from './sendAttempt.js';
import type { MailedPaper } from './sendAttempt.js';
import { returnedExact } from './orderCredit.js';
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
  retakeBacklogs,
  retakeLine,
  backlogOf,
  stockItemsOf,
  salesOrderInvoice,
  REVERSE_LINES_SETTING,
} from './salesOrders.js';
import { bookToday, bookYearOf } from '../time/day.js';
import { billedExact, refreshOrderLines, invoicingPolicy } from './orderInvoiceLink.js';
import { heldByNote, standingByNote } from './orderSupplyDates.js';
import { ceilMilli, isMore, whole } from './unitMath.js';
import type { SoLineRow, SalesOrderRow } from './salesOrders.js';
import { recordStockMove } from '../stock/movements.js';
// D00 G3 (use-site): the items' standard bin in the company's default warehouse.
import { siteBinFor, companyDefaultWarehouse, deliveryLineDecision, auditBlockOverride, blockWarningText, parseBlockWarning } from './itemSite.js';
import type { BlockWarningStamp } from './itemSite.js';
import { allowNegativeStockAt, balanceFor } from '../inventory/movement.js';
import { daysNeeded, judgeDaysLeft } from './customerDaysLeft.js';
import { judgeShipDay } from './shipDay.js';
import { appendAuditLog } from '../ledger/auditLog.js';
import { judgeReservedLots, lotClaims, restoreAsks, settleAsks } from '../stock/lotAsks.js';
import type { LotClaims } from '../stock/lotAsks.js';
import { pickTracked } from './deliveryTracking.js';
import type { PickedLine, TakenStock } from './deliveryTracking.js';
import { findLocation, onHandFor } from '../stock/shared.js';
import { uploadFile, linkFile, setFileRetention, getFileContent } from '../files/index.js';
import { statutoryRetentionUntil } from '../files/retention.js';
import { autoSendEnabled, configuredRelayMode } from './invoice.js';
import { buildTextPdf } from './textPdf.js';
import { recordDispatch } from '../customization/dispatch.js';
import { paperMailBody } from '../customization/paperMail.js';
import { dnCanTransition } from './salesOrderEnums.js';
import { isValidRateDate } from '../vat/rateEras.js';
import { customerLocale, orderWords, swissDate, defaultTemplateFor, swissMoney } from './orderTexts.js';
import { getSetting } from '../settings/index.js';
import { convertsFrom } from '../customization/process/convertTable.js';
import { moveStatus } from '../customization/process/statusDoor.js';
import { lineGross } from './lineAmount.js';
import { agreedValue } from './orderDiscount.js';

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
  /** D00 G3 (R1): the block warning stamped when the line shipped (JSON), null when no block spoke. */
  block_warning?: string | null;
  /** US-D03.44: the lot and the serial number the line takes; NULL for an item that is followed by neither. */
  lot_id?: string | null;
  serial_id?: string | null;
  /** The return that cancelled the issue of this line; NULL while its goods are out. */
  return_movement_id?: string | null;
  /** US-D03.40: the line was taken back on its own. */
  reversed_reason?: string | null;
  reversed_at?: string | null;
  reversed_by?: string | null;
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
        lotId: l.lot_id ?? null,
        serialId: l.serial_id ?? null,
        blockWarning: parseBlockWarning(l.block_warning),
        ...(l.reversed_at == null ? {} : { reversed: { reason: l.reversed_reason ?? null, at: l.reversed_at, by: l.reversed_by ?? null } }),
      })),
    },
  });
}

/** The still-deliverable remainder of a line, in thousandths. */
function outstanding(line: SoLineRow): number {
  return line.qty - line.delivered_qty;
}

/** One line a caller asks a note to carry. US-D03.44: `lotId` and `serialId` name what it takes from the shelf. */
export interface DeliveryLineInput {
  soLineId: string;
  qty: number;
  lotId?: string | null;
  serialId?: string | null;
}

/**
 * US-D03.3: draft a delivery note for the stock-tracked lines of a confirmed order. With no explicit
 * `lines`, it defaults to every stock line's undelivered qty from one D01 location; an explicit line
 * may ship less (a partial). Over-delivery (`qty > outstanding`), a zero/fractional qty, or an unknown
 * so_line are all pre-checked BEFORE any write, so a refusal writes zero rows. Nothing is issued here.
 */
export function createDeliveryNote(
  ctx: WorkspaceContext,
  input: { salesOrderId?: string; locationId?: string; lines?: DeliveryLineInput[]; shippedOn?: string; idempotencyKey?: string } & ShippingInput,
): Result {
  // Every check that decides this write is read inside its transaction: a second process on the book waits for it.
  return ctx.store.tx(() => createDeliveryNoteLocked(ctx, input));
}

/** The ship day a call names: a calendar day, never after the book's day. */
function shipDayRefusal(shippedOn: unknown, day: string): Result | null {
  if (typeof shippedOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(shippedOn) || !isValidRateDate(shippedOn)) return err('invalid_input', { field: 'shippedOn', reason: 'an ISO day, YYYY-MM-DD' });
  return shippedOn > day ? err('invalid_input', { field: 'shippedOn', reason: 'after_issue_day', issueDay: day }) : null;
}

function createDeliveryNoteLocked(
  ctx: WorkspaceContext,
  input: { salesOrderId?: string; locationId?: string; lines?: DeliveryLineInput[]; shippedOn?: string; idempotencyKey?: string } & ShippingInput,
): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'delivery_note_create');
    if (replay !== undefined) return replay;
  }
  const order = readOrder(ctx, input.salesOrderId);
  if (order === undefined) return err('not_found', { salesOrderId: input.salesOrderId });
  // K6: the one convert table names the statuses a delivery note is made from (`confirmed`, `partially_delivered`).
  if (!convertsFrom('sales_order', 'delivery_note', order.status)) {
    return err('invalid_transition', { from: order.status, to: 'delivery', salesOrderId: order.id });
  }
  // D235 W4 (US-D03.35, ful-hold): an order on hold is not delivered (the one hold guard, before any write).
  const held = orderHoldRefusal(ctx, order);
  if (held !== null) return held;
  const lines = readLines(ctx, order.id);
  const location = findLocation(ctx, input.locationId ?? siteBinOfNote(ctx, lines, input.lines));
  if (location === undefined) return err('not_found', { locationId: input.locationId });

  const byId = new Map(lines.map((l) => [l.id, l]));

  // Resolve the note's lines, validating each as a pure read (no write) so an over-delivery refuses
  // with zero rows written. US-D03.45: the same order line named twice is judged on its sum, not each time on its own.
  let asked: DeliveryLineInput[];
  if (Array.isArray(input.lines) && input.lines.length > 0) {
    asked = [];
    const askedOf = new Map<string, number>();
    for (const [index, req] of input.lines.entries()) {
      const position = index + 1;
      const soLine = byId.get(req.soLineId);
      if (soLine === undefined) return err('unknown_line', { position, soLineId: req.soLineId });
      if (!lineIsStockTracked(ctx, soLine)) {
        return err('not_stock_tracked', { position, soLineId: req.soLineId });
      }
      const qtyErr = validateShipQty(req.qty, outstanding(soLine));
      if (qtyErr !== null) return { ...qtyErr, position } as Result;
      const total = (askedOf.get(soLine.id) ?? 0) + req.qty;
      if (total > outstanding(soLine)) return err('over_delivery', { position, soLineId: soLine.id, qty: total, outstanding: outstanding(soLine) });
      askedOf.set(soLine.id, total);
      asked.push(req);
    }
  } else {
    asked = lines
      .filter((l) => lineIsStockTracked(ctx, l) && outstanding(l) > 0)
      .map((l) => ({ soLineId: l.id, qty: outstanding(l) }));
  }
  if (asked.length === 0) return err('no_lines', { salesOrderId: order.id });
  // US-D03.44 (row lg-use-dn-lot): what each line takes from the shelf. An item followed by lot or serial number names
  // it, or the note takes what expires first (`delivery_notes.lot_pick`); a note that could never be issued is refused here.
  const plannedOf: PickedLine[][] = [];
  const taken: TakenStock = new Map();
  // ONE read (critic r1 sweep on sales-book-day): the day a lot is judged on and the number year are the book's day and year
  // of the row's `created_at` (engine-book-day: the D03 cluster is on the book's day).
  const at = ctx.clock.now();
  const pickDay = bookToday(ctx, at);
  const needed = daysNeeded(ctx, order.contact_id);
  const claimsOf = new Map<string, LotClaims>();
  const claims = (itemId: string): LotClaims => {
    let of = claimsOf.get(itemId);
    if (of === undefined) claimsOf.set(itemId, (of = lotClaims(ctx, itemId)));
    return of;
  };
  // A line that names its lot or serial number takes it before a line that lets the note choose.
  const choosing = (r: { lotId?: unknown; serialId?: unknown }): number => (typeof r.serialId === 'string' ? 0 : typeof r.lotId === 'string' ? 1 : 2);
  for (const [index, req] of [...asked.entries()].sort(([i, a], [j, b]) => choosing(a) - choosing(b) || i - j)) {
    const picked = pickTracked(ctx, byId.get(req.soLineId) as SoLineRow, req, { locationId: location.id, day: pickDay, position: index + 1, shipDay: input.shippedOn ?? pickDay, needed, claims }, taken);
    if ('ok' in picked) return picked;
    plannedOf[index] = picked.lines;
  }
  const planned = plannedOf.flat();
  // D235 W4 (US-D03.28, ful-ship-policy): under `complete` (the order's own policy, else the workspace's) a note
  // ships every open stock line in full and only when the location covers all of it; `partial` (default) as today.
  if (shipPolicyOf(ctx, order) === 'complete') {
    const open = lines.filter((l) => lineIsStockTracked(ctx, l) && outstanding(l) > 0);
    const plannedQty = new Map<string, number>();
    for (const p of planned) plannedQty.set(p.soLineId, (plannedQty.get(p.soLineId) ?? 0) + p.qty);
    const short = open.filter((l) => (plannedQty.get(l.id) ?? 0) < outstanding(l)).map((l) => l.id);
    const need = new Map<string, number>();
    for (const l of open) need.set(l.item_id as string, (need.get(l.item_id as string) ?? 0) + (stampedStockMilli(l, outstanding(l)) ?? outstanding(l)) / 1000);
    const uncovered = [...need].filter(([itemId, units]) => onHandFor(ctx, itemId, location.id) < units).map(([itemId]) => itemId);
    if (short.length > 0 || uncovered.length > 0) {
      return err('incomplete_delivery', { salesOrderId: order.id, shipPolicy: 'complete', shortSoLineIds: short, uncoveredItemIds: uncovered });
    }
  }
  const shipping = shippingColumns(input);
  if ('ok' in shipping) return shipping;
  // US-D03.53: the ship day a draft is made with stays on it until the issue, which judges how far back it lies.
  const dayRefused = input.shippedOn === undefined ? null : shipDayRefusal(input.shippedOn, pickDay);
  if (dayRefused !== null) return dayRefused;

  const run = (): Result => {
    const year = bookYearOf(ctx, at);
    const id = ctx.ids.next('dn');
    const number = nextNumber(ctx, 'delivery_note', year);
    ctx.store.db
      .prepare(
        `INSERT INTO delivery_note (id, workspace_id, sales_order_id, number, location_id, status, issued_at, shipped_on, artifact_document_id, actor, created_at)
         VALUES (?, ?, ?, ?, ?, 'draft', NULL, ?, NULL, ?, ?)`,
      )
      .run(id, ctx.workspaceId, order.id, number, location.id, input.shippedOn ?? null, ctx.actor, at);
    const insert = ctx.store.db.prepare(
      'INSERT INTO dn_line (id, workspace_id, delivery_note_id, so_line_id, qty, lot_id, serial_id, stock_movement_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)',
    );
    for (const p of planned) {
      insert.run(ctx.ids.next('dnline'), ctx.workspaceId, id, p.soLineId, p.qty, p.lotId, p.serialId, at);
    }
    writeShipping(ctx, id, shipping.columns);
    return noteView(ctx, id);
  };

  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'delivery_note_create', run);
  }
  return ctx.store.tx(run);
}

/**
 * D00 G3 (use-site, US-D00.45, .46): a note drafted without a location takes the standard bin the items' rows name
 * in the company's default warehouse, when `items.site_records` is on and every line to ship names the SAME bin.
 * Otherwise undefined, and the note is refused for its missing location exactly as before (D278).
 */
function siteBinOfNote(ctx: WorkspaceContext, lines: SoLineRow[], requested: { soLineId: string }[] | undefined): string | undefined {
  const wanted = Array.isArray(requested) && requested.length > 0 ? new Set(requested.map((r) => r.soLineId)) : null;
  const shipping = lines.filter((l) => (wanted === null ? outstanding(l) > 0 && lineIsStockTracked(ctx, l) : wanted.has(l.id)));
  if (shipping.length === 0) return undefined;
  const warehouseId = companyDefaultWarehouse(ctx);
  const bins = new Set(shipping.map((l) => siteBinFor(ctx, l.item_id, { warehouseId })));
  const [only] = [...bins];
  return bins.size === 1 && typeof only === 'string' ? only : undefined;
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
  input: {
    deliveryNoteId?: string;
    actor?: string;
    idempotencyKey?: string;
    shippedOn?: string;
    /** D299 rule 3: override a `refuse` sale block on this note's lines once (`override_item_block`), with a reason. */
    overrideBlock?: boolean | null;
    overrideReason?: string | null;
    /** US-D03.49: book a ship day far back once under `delivery_notes.old_ship_day` = refuse, with the reason. */
    allowOldShipDay?: boolean;
    /** US-D03.55: send a lot with fewer days left than the customer needs once under `delivery_notes.days_left` = refuse. */
    allowShortDated?: boolean;
    /** US-J01.22: send goods of a lot named for another order once under `stock.lot_reserved_for_other` = refuse. */
    allowReservedLot?: boolean;
    /** US-D03.39: draft the invoice in the same act (`sales_orders.deliver_and_invoice` = on); neither happens without the other. */
    invoice?: boolean;
    chargeDay?: unknown;
  } & ShippingInput,
): Result {
  // Every check that decides this write is read inside its transaction: a second process on the book waits for it.
  return ctx.store.tx(() => issueDeliveryNoteLocked(ctx, input));
}

function issueDeliveryNoteLocked(
  ctx: WorkspaceContext,
  input: {
    deliveryNoteId?: string;
    actor?: string;
    idempotencyKey?: string;
    shippedOn?: string;
    /** D299 rule 3: override a `refuse` sale block on this note's lines once (`override_item_block`), with a reason. */
    overrideBlock?: boolean | null;
    overrideReason?: string | null;
    /** US-D03.49: book a ship day far back once under `delivery_notes.old_ship_day` = refuse, with the reason. */
    allowOldShipDay?: boolean;
    /** US-D03.55: send a lot with fewer days left than the customer needs once under `delivery_notes.days_left` = refuse. */
    allowShortDated?: boolean;
    /** US-J01.22: send goods of a lot named for another order once under `stock.lot_reserved_for_other` = refuse. */
    allowReservedLot?: boolean;
    /** US-D03.39: draft the invoice in the same act (`sales_orders.deliver_and_invoice` = on); neither happens without the other. */
    invoice?: boolean;
    chargeDay?: unknown;
  } & ShippingInput,
): Result {
  if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0) {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, 'delivery_note_issue');
    if (replay !== undefined) return replay;
  }
  // D235 W0 (US-D03.12, ful-date): the ship day, the issue day unless the person names another; never after it.
  // ONE read of the issue day (the book's day): the stored `issued_at`, the movements' `moved_at` and the answer.
  const issueDay = today(ctx);
  if (input.shippedOn !== undefined) {
    const refused = shipDayRefusal(input.shippedOn, issueDay);
    if (refused !== null) return refused;
  }
  if (input.invoice !== undefined && typeof input.invoice !== 'boolean') return err('invalid_input', { field: 'invoice' });
  if (input.invoice === true && getSetting<string>(ctx, DELIVER_AND_INVOICE_SETTING) !== 'on') return err('setting_off', { setting: DELIVER_AND_INVOICE_SETTING });
  if (input.chargeDay !== undefined && input.invoice !== true) return err('invalid_input', { field: 'chargeDay' });
  const note = readNote(ctx, input.deliveryNoteId);
  if (note === undefined) return err('not_found', { deliveryNoteId: input.deliveryNoteId });
  if (!dnCanTransition(note.status as 'draft' | 'issued' | 'cancelled', 'issued')) {
    return err('invalid_transition', { from: note.status, to: 'issued', deliveryNoteId: note.id });
  }
  // US-D03.53: without a day of its own the issue takes the day the draft was made with.
  const shippedOn = input.shippedOn ?? note.shipped_on ?? issueDay;
  const judgedDay = judgeShipDay(ctx, shippedOn, issueDay, input);
  if ('refusal' in judgedDay) return judgedDay.refusal;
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

  // Pre-check: over-delivery per ORDER line (US-D03.45: a note may carry it on several lines) and the required units per
  // item, lot and serial number at this location. Pure reads, so a refusal writes zero rows (the C02 tx-atomicity trap).
  const required = new Map<string, { itemId: string; lotId: string | null; serialId: string | null; units: number }>();
  const shippedOf = new Map<string, number>(); // so_line id -> thousandths on this note
  // D299 rules 2 and 3 (US-D00.46): each line's block, decided here as a pure read so a refusal writes zero rows: a
  // `refuse` sale block is refused unless the override is granted; a not_kept warehouse ships with the warning.
  const stamps = new Map<string, BlockWarningStamp | null>(); // dn_line id -> stamp
  for (const [position, dl] of dnLines.entries()) {
    const soLine = orderLines.get(dl.so_line_id);
    if (soLine === undefined) return err('unknown_line', { soLineId: dl.so_line_id });
    const qtyErr = validateShipQty(dl.qty, outstanding(soLine));
    if (qtyErr !== null) return qtyErr;
    const shippedQty = (shippedOf.get(soLine.id) ?? 0) + dl.qty;
    if (shippedQty > outstanding(soLine)) return err('over_delivery', { soLineId: soLine.id, qty: shippedQty, outstanding: outstanding(soLine) });
    shippedOf.set(soLine.id, shippedQty);
    const itemId = soLine.item_id as string;
    const block = deliveryLineDecision(ctx, itemId, note.location_id, position, { overrideBlock: input.overrideBlock, overrideReason: input.overrideReason });
    if ('refusal' in block) return block.refusal;
    stamps.set(dl.id, block.stamp);
    // D00 G1 (US-D00.37, R1): a line in another unit ships its quantity converted by the line's stamped factor.
    const stockMilli = stampedStockMilli(soLine, dl.qty);
    if (stockMilli === null || stockMilli % 1000 !== 0) {
      return err('unit_conversion_inexact', { soLineId: soLine.id, qty: dl.qty, reason: 'the shipped quantity does not convert to whole stock units by the line factor' });
    }
    const lotId = dl.lot_id ?? null;
    const serialId = dl.serial_id ?? null;
    const shelf = JSON.stringify([itemId, lotId, serialId]);
    required.set(shelf, { itemId, lotId, serialId, units: (required.get(shelf)?.units ?? 0) + stockMilli / 1000 });
  }
  // US-D03.46: a company that allows negative stock (`inventory_set_config`, or the item's warehouse row) allows it
  // here too, as on every other way out of the warehouse. A NAMED lot or serial number has to lie on the shelf either way.
  const mayGoNegative = (itemId: string, lotId: string | null, serialId: string | null): boolean =>
    lotId === null && serialId === null && allowNegativeStockAt(ctx, itemId, note.location_id as string);
  for (const { itemId, lotId, serialId, units } of required.values()) {
    if (mayGoNegative(itemId, lotId, serialId)) continue;
    const available = balanceFor(ctx, { itemId, locationId: note.location_id, lotId, serialId });
    if (available < units) {
      return err('insufficient_stock', {
        itemId,
        locationId: note.location_id,
        ...(lotId !== null ? { lotId } : {}),
        ...(serialId !== null ? { serialId } : {}),
        available,
        required: units,
      });
    }
  }

  // US-D03.55: the days a lot has left on the day it leaves, against what this customer needs.
  const judgedDays = judgeDaysLeft(ctx, order.contact_id, shippedOn, dnLines.map((dl) => ({ soLineId: dl.so_line_id, itemId: (orderLines.get(dl.so_line_id) as SoLineRow).item_id as string, lotId: dl.lot_id ?? null })), input);
  if ('refusal' in judgedDays) return judgedDays.refusal;
  const judgedLots = judgeReservedLots(ctx, [...required.values()], order.id, input);
  if ('refusal' in judgedLots) return judgedLots.refusal;

  const shipping = shippingColumns(input);
  if ('ok' in shipping) return shipping;

  const key = input.idempotencyKey ?? note.id;
  const run = (): Result => {
    writeShipping(ctx, note.id, shipping.columns);
    const movements: { dnLineId: string; stockMovementId: string }[] = [];
    const warnings: unknown[] = [...(judgedDay.warning === null ? [] : [judgedDay.warning]), ...judgedDays.warnings, ...judgedLots.warnings];
    const goneOf = new Map<string, number>(); // so_line id -> thousandths this note has issued so far
    for (const dl of dnLines) {
      const soLine = orderLines.get(dl.so_line_id) as SoLineRow;
      const lotId = dl.lot_id ?? null;
      const serialId = dl.serial_id ?? null;
      const move = recordStockMove(ctx, {
        itemId: soLine.item_id as string,
        locationId: note.location_id as string,
        // D00 G1 (R1): the stamped factor (checked exact above); a line of today moves dl.qty / 1000 as before.
        qty: (stampedStockMilli(soLine, dl.qty) as number) / 1000,
        reason: 'issue',
        ...(lotId !== null ? { lotId } : {}),
        ...(serialId !== null ? { serialId } : {}),
        ...(mayGoNegative(soLine.item_id as string, lotId, serialId) ? { allowNegative: true } : {}),
        refKind: 'delivery_note',
        refId: note.id,
        idempotencyKey: `${key}#${dl.id}`,
        // The movement is dated with the note's issue day, the act's one read (engine-book-day): the note, its
        // movements, the stocktake freeze and the year-end accrual are all on the book's day (critic r2 R2-S1, r3 R3-A1).
        movedAt: issueDay,
      }, { reservedLotJudged: true });
      if (!move.ok) throw new SalesOrderAbort(move);
      const firstMovement = (move as unknown as { movements: { id: string }[] }).movements[0];
      if (firstMovement === undefined) throw new SalesOrderAbort(err('stock_move_no_movement', { soLineId: dl.so_line_id }));
      const movementId = firstMovement.id;
      // A lot on hold or past its day went out under `stock.expired_lot` = warn: the answer says so.
      if (lotId !== null) warnings.push(...((move as unknown as { warnings?: unknown[] }).warnings ?? []));
      // D00 G3 (R1, D299): the line keeps the block it met (a granted override, a not_kept warehouse being emptied, a
      // `warn` sale block); a granted override is recorded once, with this line. No block: null, exactly as before.
      const stamp = stamps.get(dl.id) ?? null;
      if (stamp !== null && stamp.overridden) auditBlockOverride(ctx, { itemId: soLine.item_id as string, lineKind: 'dn_line', lineId: dl.id, stamp });
      ctx.store.db
        .prepare('UPDATE dn_line SET stock_movement_id = ?, block_warning = ? WHERE workspace_id = ? AND id = ?')
        .run(movementId, blockWarningText(stamp), ctx.workspaceId, dl.id);
      ctx.store.db
        .prepare('UPDATE so_line SET delivered_qty = delivered_qty + ? WHERE workspace_id = ? AND id = ?')
        .run(dl.qty, ctx.workspaceId, dl.so_line_id);
      // Recompute the line's backorder against post-issue on-hand.
      const gone = (goneOf.get(soLine.id) ?? 0) + dl.qty;
      goneOf.set(soLine.id, gone);
      ctx.store.db
        .prepare('UPDATE so_line SET backorder_qty = ? WHERE workspace_id = ? AND id = ?')
        .run(backlogOf(ctx, soLine, soLine.qty - soLine.delivered_qty - gone), ctx.workspaceId, dl.so_line_id);
      movements.push({ dnLineId: dl.id, stockMovementId: movementId });
    }
    // K6: the issue through the one status door (`dnCanTransition`, judged above on the same note).
    moveStatus(ctx, {
      family: 'delivery_note',
      id: note.id,
      from: note.status,
      to: 'issued',
      set: { issued_at: issueDay, shipped_on: shippedOn, actor: input.actor ?? ctx.actor },
    });
    if (judgedDays.reason !== null) {
      appendAuditLog(
        { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
        { entityKind: 'delivery_note', entityId: note.id, action: `lot_short_dated: ${judgedDays.reason}`, actor: ctx.actor, at: ctx.clock.now() },
      );
    }
    if (judgedLots.reason !== null) {
      appendAuditLog(
        { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
        { entityKind: 'delivery_note', entityId: note.id, action: `lot_reserved_for_other: ${judgedLots.reason}`, actor: ctx.actor, at: ctx.clock.now() },
      );
    }
    if (judgedDay.reason !== null) {
      appendAuditLog(
        { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
        { entityKind: 'delivery_note', entityId: note.id, action: `ship_day_old: ${judgedDay.reason}`, actor: ctx.actor, at: ctx.clock.now() },
      );
    }
    const status = applyDerivedStatus(ctx, note.sales_order_id);
    settleAsks(ctx, [...goneOf.keys()], 'delivered', note.id);
    retakeBacklogs(ctx, stockItemsOf(ctx, note.sales_order_id));
    // US-D03.39: `sales_order_invoice` itself, inside this transaction: what it refuses takes the delivery back too.
    const invoiced = input.invoice === true ? salesOrderInvoice(ctx, { salesOrderId: note.sales_order_id, ...(input.actor === undefined ? {} : { actor: input.actor }), ...(input.chargeDay === undefined ? {} : { chargeDay: input.chargeDay }) }) : null;
    if (invoiced !== null && !invoiced.ok) throw new SalesOrderAbort(invoiced);
    warnings.push(...((invoiced as { warnings?: unknown[] } | null)?.warnings ?? []));
    const nv = noteView(ctx, note.id);
    const ov = orderView(ctx, note.sales_order_id, issueDay);
    return ok({
      ...(nv as unknown as Record<string, unknown>),
      ...(invoiced === null ? {} : { invoiceId: (invoiced as unknown as { invoiceId: string }).invoiceId }),
      salesOrder: (ov as unknown as { salesOrder: unknown }).salesOrder,
      movements,
      deliveryNoteIssuedId: note.id,
      partiallyDeliveredOrderId: status === 'partially_delivered' ? note.sales_order_id : null,
      deliveredOrderId: status === 'delivered' ? note.sales_order_id : null,
      ...(warnings.length > 0 ? { warnings } : {}),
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

/** `off` (default) or `on`: a delivery may draft its invoice in the same act (US-D03.39). */
export const DELIVER_AND_INVOICE_SETTING = 'sales_orders.deliver_and_invoice';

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
 * chokepoint, `billedExact`): then a credit note or the parked "Retoure über den Auftrag" is the way. Under
 * `sales_orders.invoicing_policy = ordered` an invoice bills the order, not the delivery, so it does not hold a
 * delivery back. A draft invoice that held the quantity is no refusal: the issue guard then refuses it
 * `exceeds_order` until it is corrected. The order status re-derives through the chokepoint (it may fall back to
 * `confirmed`). Every refusal is a pure read before the transaction; a D01 refusal rolls the whole reversal back.
 */
export function reverseDeliveryNote(
  ctx: WorkspaceContext,
  input: { deliveryNoteId?: string; dnLineIds?: unknown; reason?: unknown; allowAfterCount?: unknown; overrideReason?: unknown; idempotencyKey?: string },
): Result {
  const mayNotCancel = cancelRefused(ctx, true);
  if (mayNotCancel !== null) return mayNotCancel;
  // Every check that decides this write is read inside its transaction: a second process on the book waits for it.
  return ctx.store.tx(() => reverseDeliveryNoteLocked(ctx, input));
}

/** The lines a call names, judged; `lines: null` when it names none and the whole note is meant. */
function linesToTakeBack(ctx: WorkspaceContext, deliveryNoteId: string, all: readonly DnLineRow[], ids: unknown): { lines: DnLineRow[] | null } | { refusal: Result } {
  if (ids === undefined) return { lines: null };
  if (getSetting<string>(ctx, REVERSE_LINES_SETTING) !== 'on') return { refusal: err('setting_off', { setting: REVERSE_LINES_SETTING }) };
  if (!Array.isArray(ids) || ids.length === 0) return { refusal: err('invalid_input', { field: 'dnLineIds' }) };
  const lines: DnLineRow[] = [];
  for (const [index, id] of ids.entries()) {
    const line = all.find((l) => l.id === id);
    if (line === undefined) return { refusal: err('unknown_line', { deliveryNoteId, position: index + 1, dnLineId: id ?? null }) };
    if (line.return_movement_id != null) return { refusal: err('already_reversed', { deliveryNoteId, position: index + 1, dnLineId: line.id }) };
    if (lines.includes(line)) return { refusal: err('invalid_input', { field: `dnLineIds[${index}]`, reason: 'named twice' }) };
    lines.push(line);
  }
  return { lines };
}

function reverseDeliveryNoteLocked(
  ctx: WorkspaceContext,
  input: { deliveryNoteId?: string; dnLineIds?: unknown; reason?: unknown; allowAfterCount?: unknown; overrideReason?: unknown; idempotencyKey?: string },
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
  const all = readDnLines(ctx, note.id);
  const out = all.filter((l) => l.return_movement_id == null);
  const named = linesToTakeBack(ctx, note.id, all, input.dnLineIds);
  if ('refusal' in named) return named.refusal;
  // Without named lines, or with all that are still out, the note itself comes back.
  const dnLines = named.lines ?? out;
  const entire = dnLines.length === out.length;
  const orderLines = new Map(readLines(ctx, note.sales_order_id).map((l) => [l.id, l]));
  // The quantity this note takes back per order line (one note may carry a line once, but sum to be safe).
  const back = new Map<string, number>();
  for (const dl of dnLines) back.set(dl.so_line_id, (back.get(dl.so_line_id) ?? 0) + dl.qty);
  if (invoicingPolicy(ctx) === 'delivered') {
    for (const [soLineId, qty] of back) {
      const line = orderLines.get(soLineId);
      if (line === undefined) return err('unknown_line', { soLineId });
      const billed = billedExact(ctx, soLineId, { issued: true });
      if (isMore(billed, whole(line.delivered_qty - qty))) {
        return err('already_invoiced', { deliveryNoteId: note.id, soLineId, invoicedQty: ceilMilli(billed), deliveredQty: line.delivered_qty, reverseQty: qty });
      }
      // Another delivery may cover the quantity, but an issued invoice that names THIS note states its day and its rate.
      const held = heldByNote(ctx, soLineId).get(note.id) ?? 0;
      const standing = standingByNote(ctx, soLineId).get(note.id)?.qty ?? 0;
      if (held > standing - qty) {
        return err('already_invoiced', { deliveryNoteId: note.id, soLineId, invoicedQty: held, deliveredQty: standing, reverseQty: qty });
      }
    }
  }
  // US-D03.54: goods the customer sent back did leave, so their delivery stands. A credit note says what came back.
  for (const [soLineId, qty] of back) {
    const returned = returnedExact(ctx, soLineId);
    const line = orderLines.get(soLineId);
    if (line !== undefined && isMore(returned, whole(line.delivered_qty - qty))) {
      return err('goods_came_back', { deliveryNoteId: note.id, soLineId, returnedQty: ceilMilli(returned), deliveredQty: line.delivered_qty, reverseQty: qty });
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
  const judged = judgePostedCancel(ctx, 'delivery_note_reverse', { ...input }, { deliveryNoteId: note.id });
  if (judged !== null) return judged;

  const run = (): Result => {
    // ONE read (critic r1 sweep on sales-book-day): `reversed_at`, the override audit, the answer's day and the return
    // movements' day (engine-book-day), all cut from this instant on the book's day.
    const reversedAt = ctx.clock.now();
    const reverseDay = bookToday(ctx, reversedAt);
    const movements: { dnLineId: string; stockMovementId: string }[] = [];
    for (const dl of dnLines) {
      const soLine = orderLines.get(dl.so_line_id) as SoLineRow;
      // D00 US-D00.37 (R1): what comes back is what left, the line's quantity by the factor STAMPED on it (2 boxes of 12
      // are 24 pieces), never the bare quantity and never the factor of today. The issue proved it exact.
      const stockMilli = stampedStockMilli(soLine, dl.qty);
      if (stockMilli === null || stockMilli % 1000 !== 0) {
        throw new SalesOrderAbort(err('unit_conversion_inexact', { soLineId: soLine.id, qty: dl.qty, reason: 'the returned quantity does not convert to whole stock units by the line factor' }));
      }
      const move = recordStockMove(
        ctx,
        {
          itemId: soLine.item_id as string,
          locationId: note.location_id as string,
          qty: stockMilli / 1000,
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
      // The act that ends the note is recorded on the note itself.
      if (!entire) {
        ctx.store.db
          .prepare('UPDATE dn_line SET reversed_reason = ?, reversed_at = ?, reversed_by = ? WHERE workspace_id = ? AND id = ?')
          .run(reason, reversedAt, ctx.actor, ctx.workspaceId, dl.id);
      }
      ctx.store.db
        .prepare('UPDATE so_line SET delivered_qty = delivered_qty - ? WHERE workspace_id = ? AND id = ?')
        .run(dl.qty, ctx.workspaceId, dl.so_line_id);
    }
    if (entire) {
      // K6: the reversal through the one status door (`issued -> reversed`, DN_TRANSITIONS).
      moveStatus(ctx, {
        family: 'delivery_note',
        id: note.id,
        from: note.status,
        to: 'reversed',
        set: { reversed_reason: reason, reversed_at: reversedAt, reversed_by: ctx.actor },
      });
      // No paper is made after this one: a note that lost lines first names the last one it filed.
      ctx.store.db
        .prepare(
          `UPDATE delivery_note SET artifact_document_id = (SELECT f.id FROM stored_file f WHERE f.workspace_id = delivery_note.workspace_id
              AND f.entity_kind = 'delivery_note' AND f.entity_id = delivery_note.id AND f.filename = delivery_note.number || '.pdf' ORDER BY f.rowid DESC LIMIT 1)
            WHERE workspace_id = ? AND id = ? AND artifact_document_id IS NULL`,
        )
        .run(ctx.workspaceId, note.id);
    } else {
      // US-D03.40: the others stay delivered and the note stays issued. The paper filed with the line on it stays filed and
      // linked (OR 958f); the next one says what was really delivered.
      ctx.store.db.prepare('UPDATE delivery_note SET artifact_document_id = NULL WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, note.id);
      appendAuditLog(
        { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
        { entityKind: 'delivery_note', entityId: note.id, action: `lines_reversed ${dnLines.map((l) => all.indexOf(l) + 1).join(', ')}: ${reason}`, actor: ctx.actor, at: reversedAt },
      );
    }
    // Re-take each line's backorder against the stock now back on the shelf, then re-derive through the chokepoint.
    restoreAsks(ctx, [...back.keys()], note.id);
    settleAsks(ctx, [...back.keys()], 'delivery_reversed', note.id);
    for (const soLineId of back.keys()) retakeLine(ctx, soLineId);
    refreshOrderLines(ctx, [...back.keys()]);
    applyDerivedStatus(ctx, note.sales_order_id);
    retakeBacklogs(ctx, stockItemsOf(ctx, note.sales_order_id));
    if (overrode) {
      ctx.audit.record({ entityKind: 'delivery_note', entityId: note.id, action: 'override_counted_since_issue', actor: ctx.actor, at: reversedAt });
    }
    const nv = noteView(ctx, note.id);
    const ov = orderView(ctx, note.sales_order_id, reverseDay);
    return ok({
      ...(nv as unknown as Record<string, unknown>),
      salesOrder: (ov as unknown as { salesOrder: unknown }).salesOrder,
      movements,
      deliveryNoteReversedId: entire ? note.id : null,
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
  dnLines: readonly { so_line_id: string; qty: number; lot_id?: string | null; serial_id?: string | null }[],
  orderLines: ReadonlyMap<string, SoLineRow>,
  columns: readonly string[] = [],
  showPrices: 'none' | 'net' = 'none',
): string[] {
  const contactId = order?.contact_id ?? null;
  const locale = customerLocale(ctx, contactId, 'delivery_note');
  const w = orderWords(locale);
  const { sender, recipientName, recipientAddress } = orderParties(ctx, contactId);
  const item = ctx.store.db.prepare('SELECT name, item_sku, unit FROM item WHERE workspace_id = ? AND id = ?');
  const shipDay = (note.shipped_on ?? note.issued_at ?? today(ctx)).slice(0, 10);
  const showSku = columns.length === 0 || columns.includes('sku');
  const showUnit = columns.length === 0 || columns.includes('unit');
  const nets = showPrices === 'net' ? slipLineNets(ctx, note, dnLines, orderLines) : [];
  // D04.3a: a discount stands here as on the invoice (`documents.show_discount`), for the quantity of this slip.
  const show = showDiscountOf(ctx);
  const discounts = dnLines.map((dl, index) => {
    const soLine = orderLines.get(dl.so_line_id);
    return showPrices !== 'net' || soLine === undefined ? undefined : paperDiscountOf(soLine, dl.qty, soLine.unit_price_rappen, nets[index] ?? 0);
  });
  const cells = show === 'column' && discounts.some((d) => d !== undefined);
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
    [w.quantity, ...(showSku ? [w.itemNumber] : []), w.item, ...(showPrices === 'net' ? [w.unitPriceNet, ...(cells ? [sheetWords(locale).discount] : []), w.lineNet] : [])].join(' | '),
    ...dnLines.flatMap((dl, index) => {
      const soLine = orderLines.get(dl.so_line_id);
      const row =
        typeof soLine?.item_id === 'string'
          ? (item.get(ctx.workspaceId, soLine.item_id) as { name: string; item_sku: string | null; unit: string | null } | undefined)
          : undefined;
      // D00 US-D00.56: the order line's stamped name and unit; a line older than the stamp reads live.
      const text = printedItemText(soLine as unknown as { stamp_name?: string | null; stamp_unit?: string | null } | undefined, row);
      const qty = [(dl.qty / 1000).toString(), showUnit ? unitWord(text.unit ?? null, dl.qty, locale) : ''].filter((p) => p.length > 0).join(' ');
      const name = [soLine?.description ?? text.name ?? '', trackedWords(ctx, dl, w)].filter((p) => p.length > 0).join(' ');
      const { prices, below } =
        showPrices === 'net' && soLine !== undefined
          ? plainPriceCells(show, cells, { quantityMilli: dl.qty, unitPriceMinor: soLine.unit_price_rappen, netMinor: nets[index] ?? 0 }, discounts[index], sheetWords(locale), swissMoney, percent)
          : { prices: [], below: null };
      return [
        [qty, ...(showSku ? [row?.item_sku ?? ''] : []), name, ...prices].join(' | '),
        ...(below === null ? [] : [['', ...(showSku ? [''] : []), below[0], '', below[1]].join(' | ')]),
      ];
    }),
    ...(showPrices === 'net'
      ? [
          '',
          `${w.totalNet}: ${order?.currency ?? ''} ${swissMoney(nets.reduce((sum, n) => sum + n, 0))}`,
        ]
      : []),
  ];
}

/** US-D03.44: the lot (with its last day, worded by its kind) and the serial number a slip line went out with, in brackets; '' for neither. */
function trackedWords(ctx: WorkspaceContext, dl: { lot_id?: string | null; serial_id?: string | null }, w: ReturnType<typeof orderWords>): string {
  const parts: string[] = [];
  if (typeof dl.lot_id === 'string') {
    const lot = ctx.store.db.prepare('SELECT number, expiry_date, day_kind FROM lot WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, dl.lot_id) as { number: string; expiry_date: string | null; day_kind: string | null } | undefined;
    // US-J01.17: the word says what the lot's record says its last day is (`lotDayKindOf`), so the paper never calls a
    // use-by day a best-before day. The day itself is read through `lotDay` alone.
    const day = lot === undefined ? null : lotDay(lot.expiry_date).day;
    if (lot !== undefined) parts.push(`${w.lot} ${lot.number}${day === null ? '' : `, ${lotDayKindOf(lot.day_kind) === 'use_by' ? w.useBy : w.bestBefore} ${swissDate(day)}`}`);
  }
  if (typeof dl.serial_id === 'string') {
    const serial = ctx.store.db.prepare('SELECT number FROM serial WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, dl.serial_id) as { number: string } | undefined;
    if (serial !== undefined) parts.push(`${w.serial} ${serial.number}`);
  }
  return parts.length === 0 ? '' : `(${parts.join(', ')})`;
}

/**
 * The net amount of each shipped quantity at its order line's net unit price. With a discount (D04.3a): what this quantity adds
 * to what the earlier slips of the line shipped, so the slips add up to the order.
 */
function slipLineNets(ctx: WorkspaceContext, note: DeliveryNoteRow, dnLines: readonly { so_line_id: string; qty: number }[], orderLines: ReadonlyMap<string, SoLineRow>): number[] {
  const earlier = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(dl.qty), 0) FROM dn_line dl
         JOIN delivery_note dn ON dn.workspace_id = dl.workspace_id AND dn.id = dl.delivery_note_id
         JOIN delivery_note own ON own.workspace_id = dn.workspace_id AND own.id = ?
        WHERE dl.workspace_id = ? AND dl.so_line_id = ? AND dl.reversed_at IS NULL AND dn.status = 'issued' AND dn.id <> own.id
          AND (dn.issued_at < own.issued_at OR (dn.issued_at = own.issued_at AND dn.rowid < own.rowid))`,
    )
    .pluck();
  const shipped = new Map<string, number>();
  return dnLines.map((dl) => {
    const soLine = orderLines.get(dl.so_line_id);
    if (soLine === undefined) return 0;
    if (soLine.discount_kind == null) return lineGross(dl.qty, soLine.unit_price_rappen);
    const before = shipped.get(dl.so_line_id) ?? (earlier.get(note.id, ctx.workspaceId, dl.so_line_id) as number);
    shipped.set(dl.so_line_id, before + dl.qty);
    return agreedValue(soLine, whole(before + dl.qty)) - agreedValue(soLine, whole(before));
  });
}

/** D235 W4 (US-D03.29): the parcel lines of a Lieferschein, only the fields that are filled. */
function parcelLines(note: DeliveryNoteRow, w: ReturnType<typeof orderWords>): string[] {
  const out: string[] = [];
  if (typeof note.carrier === 'string' && note.carrier !== '') out.push(`${w.carrier}: ${note.carrier}`);
  const tracking = [note.tracking_number ?? '', note.tracking_url ?? ''].filter((p) => p !== '').join(', ');
  if (tracking !== '') out.push(`${w.tracking}: ${tracking}`);
  if (typeof note.packages === 'number') out.push(`${w.packages}: ${note.packages}`);
  if (typeof note.weight_grams === 'number') out.push(`${w.weight}: ${(note.weight_grams / 1000).toFixed(3).replace(/\.?(?<!0)0+$/, '')} kg`);
  return out;
}

/** D235 W4 (US-D03.31, slip-prices): whether a Lieferschein prints net prices (`none` default, `net`). */
export const SHOW_PRICES_SETTING = 'delivery_notes.show_prices';

/** The paper of a note as it reads now; `draft` marks one that is not issued yet. */
function slipPdf(ctx: WorkspaceContext, note: DeliveryNoteRow, draft: boolean): Buffer {
  const order = readOrder(ctx, note.sales_order_id);
  // US-D03.40: a line taken back is on no paper made after it.
  const dnLines = readDnLines(ctx, note.id).filter((l) => l.return_movement_id == null);
  const orderLines = new Map(readLines(ctx, note.sales_order_id).map((l) => [l.id, l]));
  // D235 W2 (US-D03.31, slip-template): the G05 kind `delivery_note` gives the footer text and the columns; with no
  // own template the shipped layout. An issued note comes here only on its FIRST render: a filed note is returned as
  // filed, so a later template never re-renders a filed Lieferschein (OR 958f Abs. 1, GeBüV).
  const tpl = defaultTemplateFor(ctx, 'delivery_note', order?.contact_id ?? null);
  // NO VAT statement, by design (§3): a Lieferschein is a Beleg, not a taxable document.
  const showPrices = getSetting<string>(ctx, SHOW_PRICES_SETTING) === 'net' ? 'net' : 'none';
  const [title = '', ...rest] = slipLines(ctx, note, order, dnLines, orderLines, tpl.lineItemColumns, showPrices);
  const mark = draft ? ` (${orderWords(customerLocale(ctx, order?.contact_id ?? null, 'delivery_note')).draft})` : '';
  const bodyLines = [`${title}${mark}`, ...rest, ...(tpl.footerLines.length > 0 ? ['', ...tpl.footerLines] : [])];
  return Buffer.from(buildTextPdf(bodyLines, { size: 12, left: 60, top: 780, leading: 20 }), 'latin1');
}

/**
 * US-D03.50, `delivery_note_set_shipping`: the parcel of a note that is already out. The number of the parcel is known when
 * the carrier takes it, often after the goods were booked out. A draft takes it too; a reversed or cancelled note does not
 * (`invalid_transition`). Moves no stock. The PDF that is already filed stays as it was filed (OR 958f): the answer says
 * `filedBefore: true`, and the number stands on the note and in the delivery notice.
 */
export function setDeliveryShipping(ctx: WorkspaceContext, input: { deliveryNoteId?: string; idempotencyKey?: string } & ShippingInput): Result {
  return ctx.store.tx(() => {
    const key = typeof input.idempotencyKey === 'string' && input.idempotencyKey.length > 0 ? input.idempotencyKey : undefined;
    if (key !== undefined) {
      const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'delivery_note_set_shipping');
      if (replay !== undefined) return replay;
    }
    const note = readNote(ctx, input.deliveryNoteId);
    if (note === undefined) return err('not_found', { deliveryNoteId: input.deliveryNoteId });
    if (note.status !== 'draft' && note.status !== 'issued') return err('invalid_transition', { from: note.status, to: 'shipping', deliveryNoteId: note.id });
    const shipping = shippingColumns(input);
    if ('ok' in shipping) return shipping;
    const names = Object.keys(shipping.columns);
    if (names.length === 0) return err('invalid_input', { field: 'carrier', reason: 'name at least one field of the parcel' });
    const run = (): Result => {
      const was = note as unknown as Record<string, string | number | null | undefined>;
      const changed = names.filter((n) => (was[n] ?? null) !== (shipping.columns[n] ?? null));
      writeShipping(ctx, note.id, shipping.columns);
      if (changed.length > 0) {
        appendAuditLog(
          { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
          { entityKind: 'delivery_note', entityId: note.id, action: `shipping: ${changed.map((n) => `${n} ${was[n] ?? '-'} > ${shipping.columns[n] ?? '-'}`).join(', ')}`, actor: ctx.actor, at: ctx.clock.now() },
        );
      }
      return ok({
        ...(noteView(ctx, note.id) as unknown as Record<string, unknown>),
        filedBefore: typeof note.artifact_document_id === 'string' && note.artifact_document_id.length > 0,
      });
    };
    return key !== undefined ? ctx.store.rememberIdempotent(ctx.workspaceId, key, 'delivery_note_set_shipping', run) : run();
  });
}

/**
 * US-D03.3: render the Lieferschein PDF for an ISSUED note (refuses a draft with `not_issued`), file
 * it in E00 (`entity_kind:'delivery_note'`) and lock OR 958f retention off the shipment date. The PDF
 * carries NO VAT statement (§3). Idempotent: an already-rendered note returns its existing
 * `artifactDocumentId`, one Beleg per note, never a duplicate E00 document.
 */
export function renderDeliveryNote(
  ctx: WorkspaceContext,
  input: { deliveryNoteId?: string; deliveryNoteIds?: unknown; preview?: unknown; idempotencyKey?: string },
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
  // US-D03.50: a draft is packed from its paper. `preview: true` answers the PDF marked as a draft, files nothing.
  if (input.preview !== undefined && typeof input.preview !== 'boolean') return err('invalid_input', { field: 'preview' });
  if (note.status === 'draft' && input.preview === true) {
    const draft = slipPdf(ctx, note, true);
    return ok({ deliveryNote: { id: note.id, number: note.number }, filed: false, preview: { base64: draft.toString('base64'), mime: 'application/pdf' } });
  }
  if (note.status !== 'issued') return err('not_issued', { deliveryNoteId: note.id, status: note.status });
  // Idempotent: one Beleg per note. A re-render returns the existing E00 document.
  if (typeof note.artifact_document_id === 'string' && note.artifact_document_id.length > 0) {
    return ok({ deliveryNote: { id: note.id, number: note.number }, artifactDocumentId: note.artifact_document_id });
  }

  const shipDate = (note.issued_at ?? today(ctx)).slice(0, 10);
  const contentBase64 = slipPdf(ctx, note, false).toString('base64');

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
  if (priorAttempt?.phase === 'settled') return priorAttempt.answer;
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
  const body = paperMailBody(ctx, locale, subject);
  const log = (outcome: string, recipient: string | null, degradeReason?: string): void =>
    recordDispatch(ctx, {
      documentKind: 'delivery_note',
      contactId,
      recipientEmail: recipient,
      channel: 'smtp',
      locale,
      subjectResolved: subject,
      bodyResolved: body,
      defaulted: true,
      outcome,
      ...(degradeReason !== undefined ? { degradeReason } : {}),
    });
  // The notice's own record, in one unit with its memoised result.
  const paper: MailedPaper = {
    verb: 'delivery_note_notify',
    paperId: note.id,
    scopedKey,
    record: ({ to, artifactDocumentId }) => {
      log('sent', to);
      return ok({ deliveryNote: { id: note.id, number: note.number }, transmitted: true, sentTo: to, artifactDocumentId, notifiedDeliveryNoteId: note.id });
    },
  };
  // D235 re-critic MINOR 2: the mail left under this key but its record did not land. Land it, mail nothing,
  // before every guard about sending (the send_invoice reconciliation).
  // It runs before the notify setting and the note's state: the mail is out, so its record lands whatever they say now.
  if (priorAttempt?.phase === 'transmitted') return landMail(ctx, paper);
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
  // D235 critic m1: the paper is claimed before the transport (`sendAttempt.ts`).
  const mailed = mailPaper(ctx, paper, { to, artifactDocumentId: fileId }, () => relay.send({ to, subject, body, pdfBase64 }));
  if (mailed.state === 'open') return err(mailed.error, { deliveryNoteId: note.id, email: to, transmitted: false });
  if (mailed.state === 'mailed') return mailed.answer;
  log('failed', to, mailed.reason);
  return err('email_send_failed', { deliveryNoteId: note.id, transmitted: false, reason: mailed.reason });
}
