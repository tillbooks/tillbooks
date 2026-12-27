/**
 * I02, the GOODS RECEIPT: the first-class, reversible, inspection-aware document that records what
 * physically arrived against a D02/I01 purchase order (Wave 14, cluster I).
 *
 * WHAT THIS FILE MAY AND MAY NOT DO (OP13 / §H-STOCK-AUDIT):
 *  - It NEVER writes `stock_movement` itself and NEVER writes a quantity column on `item`,
 *    `stock_location`, `lot` or `serial`. Every physical quantity change goes through J02's
 *    `inventoryMove`, which is the single write path for on-hand, and on-hand stays the pure SUM of
 *    movements.
 *  - It NEVER posts a journal entry (P3). Inventory valuation flows J03 -> J06 -> A02 and input tax
 *    arises on the A17 vendor bill, never on the physical receipt.
 *  - It DOES own `po_line.received_qty`, jointly with D02's `receipt_record`, and it maintains the
 *    shared received-quantity trail (`goods_receipt` / `goods_receipt_line`, D02's tables) so that
 *    `SUM(trail.qty for a po_line) == po_line.received_qty` stays true whichever writer produced the
 *    row. `costing.ts` (B03) re-derives a dated received quantity from exactly that trail; an I02
 *    receipt that skipped it would make B03's `asOf` figure silently wrong. See `receiptSchema.ts`.
 *
 * THE MONEY-PATH INVARIANTS THIS FILE HOLDS (asserted in `test/procurement/receipt.test.mjs`):
 *  (a) IDEMPOTENT ON ROWS. Every mutating verb rides `runTx`, so a replay under the same key returns
 *      the stored result and writes NOTHING: exactly one document, exactly one set of movements,
 *      exactly one set of trail rows. Independently of the key, the document's own status machine
 *      refuses a second post (`invalid_transition`), so a caller who forgets the key still cannot
 *      double-count stock.
 *  (b) APPEND-ONLY. A posted document is never edited. A correction is a REVERSAL: compensating J02
 *      `return` movements of equal magnitude and opposite sign, negative trail rows, and a
 *      `received_qty` rollback. The original document, its movements and its trail rows all stay
 *      permanently visible and linked (§H-AUDIT). The decision trail
 *      (`goods_receipt_doc_event`) is insert-only.
 *  (c) NO SILENT CLAMP, and NO SILENT ACCEPT (owner decision, 11.08.2026). An over-delivery is
 *      ACCEPTED at its full quantity by default and RECORDED as an exception: the excess on the
 *      line (`over_receipt_qty`), a flag on the header that `goods_receipt_list` filters on, and an
 *      append-only `over_receipt` event naming who took how many extra units against what was open.
 *      A workspace that wants a hard ceiling still gets one (`allowOverReceipt` false refuses at the
 *      open quantity with `qty_exceeds_open`; an `overReceiptPct` refuses above the tolerance with
 *      `over_receipt`), and above the ceiling the WHOLE receipt rolls back. What never happens, in
 *      either posture, is the quantity quietly becoming something other than what arrived.
 *  (d) §H-PERIOD, AGAINST THE PERIOD THE RECEIPT BELONGS TO. Every movement is stamped with the
 *      document's own stored `received_at`, and `create` / `post` / `accept_lines` / `reverse` each
 *      assert that period is open. There is deliberately NO date parameter on post, accept or
 *      reverse: a sealed year cannot be back-charged by moving the posting date into an open one,
 *      and a sealed period's stock history cannot be un-received either. Correcting a sealed period
 *      needs the A03 unlock, which is an owner-gated act.
 *  (e) §H-TENANT. Every read and every write is scoped by `workspace_id`, including the PO, the PO
 *      lines, the item, the location and the trail.
 *  (f) ATOMICITY. `runTx` has COMMIT-ON-OK semantics (D02's `poShared.ts`): a rejection anywhere,
 *      including one returned by J02 several lines in, THROWS and rolls the whole receipt back. A
 *      partially posted receipt would be corrupt stock truth, so no path here can produce one.
 *
 * PO STATUS AFTER A REVERSAL (owner decision, 11.08.2026). D02's transition table gained a
 * `received -> sent` edge, so a fully received order whose receipt is reversed walks BACK to `sent`
 * and the status tells the truth again. `syncPoStatus` below is the one place that runs, in both
 * directions, and it always asks `isPoTransitionAllowed` first, so D02's enum stays the authority.
 * `goods_receipt_create` still admits a `received` order, but for a different reason now: I01's
 * `po_amendment_apply` may RAISE an ordered quantity on a `received` PO without touching its status,
 * so `nothing_open` rather than the status is what really governs whether anything can be received.
 */

import { randomUUID } from 'node:crypto';
import type { WorkspaceContext } from '../context.js';
import { cancelRefused } from '../access/secondPerson.js';
import { placeOf } from '../purchase/linePlaces.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { isCalendarDate } from '../instance/dates.js';
import { itemNameOf, locationNameOf, runTx, readPo, readPoLines, poNotFound } from '../purchase/poShared.js';
import type { PoLineRow } from '../purchase/poShared.js';
import { inventoryMove } from '../inventory/movement.js';
import { ensureDefaultLocation } from '../inventory/defaults.js';
import { applySavedView } from '../customization/views.js';
import {
  GOODS_RECEIPT_STATUSES,
  RECEIPT_DRAFT_INSPECTION_STATUSES,
  RECOGNISED_INSPECTION_STATUSES,
  RECEIPT_SOURCE_DOCUMENT_TYPE,
  isReceiptInspectionStatus,
  isReceiptLineOp,
} from './receiptEnums.js';
import type { GoodsReceiptStatus, ReceiptEventType, ReceiptInspectionStatus, OverReceiptMode, ReceiptBillingStatus } from './receiptEnums.js';
import { OVER_RECEIPT_MODES } from './receiptEnums.js';
import { resolveContactRef, mergeIdentityRows } from '../sales/contact.js';
import type { Database } from 'better-sqlite3';
import { getSetting, settingsSet } from '../settings/settings.js';
import { resolveFxRate } from '../fx/rates.js';
import { convertMinor, parseRate } from '../fx/rateMath.js';
import { poHoldRefusal } from '../purchase/orderHold.js';
import { poLineValue, receiptLineValue, receiptLineValueFor } from '../purchase/poLineMath.js';

export { receiptLineValue, receiptLineValueFor };
import { readActiveVersion } from '../purchase/poVersion.js';
import { poCloseShort } from '../purchase/purchaseOrders.js';
import { followItemCost } from '../purchase/itemCostFollow.js';
import type { PoRow } from '../purchase/poShared.js';
import { reverseLandedCostsOfReceipt } from './landed_cost.js'; // D236 LC hook
// D236 W3PO hook: a blanket is never received; a drop-ship line moves no stock; a purchase unit books stock units.
import { poKindOf, dropshipLineOf, deliverDropship, stockQtyOf } from '../purchase/poW3.js';
import { directDeliveryChanged } from '../stock/lotAsks.js';
import { bookYearOf } from '../time/day.js';
// D00 G3 (use-site): the item's standard bin in the receiving warehouse.
import { siteBinFor, decideSiteMovement } from '../sales/itemSite.js';
import { nextInSeries } from './yearSeries.js';
import { tryMovePoStatus } from '../purchase/poStatusWrite.js';
import { configWriteTx, inOneChangeSet } from '../customization/package/ledger.js';
import { moveStatus } from '../customization/process/statusDoor.js';

const WRITE_CAP = 'manage_master_data';
const READ_CAP = 'read_master_data';

// --- rows and their wire shapes ----------------------------------------------------------------

interface DocRow {
  id: string;
  workspace_id: string;
  number: string;
  status: GoodsReceiptStatus;
  po_id: string;
  supplier_contact_id: string;
  received_at: string;
  expected_at: string | null;
  default_location_id: string | null;
  note: string | null;
  created_at: string;
  created_by: string | null;
  updated_at: string;
  posted_at: string | null;
  posted_by: string | null;
  reversed_at: string | null;
  reversed_by: string | null;
  idempotency_key: string | null;
  has_over_receipt: number;
  cancelled_at: string | null;
  cancel_reason: string | null;
  // D236 (RECEIPT_ADDITIVE_COLUMNS).
  supplier_delivery_note: string | null;
  carrier: string | null;
  tracking: string | null;
  rest_closed: number;
}

interface LineRow {
  id: string;
  workspace_id: string;
  gr_id: string;
  po_id: string;
  po_line_id: string;
  item_id: string | null;
  description: string | null;
  line_no: number;
  qty: number;
  unit_cost_rappen: number;
  location_id: string | null;
  lot_id: string | null;
  serial_id: string | null;
  inspection_status: ReceiptInspectionStatus;
  movement_id: string | null;
  trail_line_id: string | null;
  reversal_movement_id: string | null;
  reversal_trail_line_id: string | null;
  billed_qty: number;
  over_receipt_qty: number;
  note: string | null;
  recognised_at: string | null;
  rejected_at: string | null;
  reject_reason: string | null;
  // D236 (RECEIPT_ADDITIVE_COLUMNS).
  fx_rate: string | null;
  fx_rate_basis: string | null;
  tax_code: string | null;
  po_version_no: number | null;
  cost_overridden: number;
  /** The line's CHF value, rounded once (ek-ch-unit-precision); NULL on a row written before it: qty x unit cost. */
  value_rappen: number | null;
}

function mapDoc(r: DocRow): Record<string, unknown> {
  return {
    id: r.id,
    number: r.number,
    status: r.status,
    poId: r.po_id,
    supplierContactId: r.supplier_contact_id,
    receivedAt: r.received_at,
    expectedAt: r.expected_at,
    defaultLocationId: r.default_location_id,
    note: r.note,
    createdAt: r.created_at,
    createdBy: r.created_by,
    updatedAt: r.updated_at,
    postedAt: r.posted_at,
    postedBy: r.posted_by,
    reversedAt: r.reversed_at,
    reversedBy: r.reversed_by,
    hasOverReceipt: r.has_over_receipt === 1,
    cancelledAt: r.cancelled_at,
    cancelReason: r.cancel_reason,
    supplierDeliveryNote: r.supplier_delivery_note ?? null,
    carrier: r.carrier ?? null,
    tracking: r.tracking ?? null,
    restClosed: r.rest_closed === 1,
  };
}

function mapLine(ctx: WorkspaceContext, r: LineRow): Record<string, unknown> {
  return {
    id: r.id,
    grId: r.gr_id,
    poId: r.po_id,
    poLineId: r.po_line_id,
    itemId: r.item_id,
    description: r.description,
    itemName: itemNameOf(ctx, r.item_id),
    lineNo: r.line_no,
    qty: r.qty,
    unitCostRappen: r.unit_cost_rappen,
    // What the line is worth: the order's amount for this quantity, so not always quantity times the rounded unit cost.
    valueRappen: receiptLineValue(r),
    locationId: r.location_id,
    locationName: locationNameOf(ctx, r.location_id),
    lotId: r.lot_id,
    serialId: r.serial_id,
    inspectionStatus: r.inspection_status,
    movementId: r.movement_id,
    trailLineId: r.trail_line_id,
    reversalMovementId: r.reversal_movement_id,
    reversalTrailLineId: r.reversal_trail_line_id,
    billedQty: r.billed_qty,
    overReceiptQty: r.over_receipt_qty,
    note: r.note,
    recognisedAt: r.recognised_at,
    rejectedAt: r.rejected_at,
    rejectReason: r.reject_reason,
    // D236: the rate the CHF unit cost was taken at, and by which rule (ek-use-receipt-fx).
    fxRate: r.fx_rate ?? null,
    fxRateBasis: r.fx_rate_basis ?? null,
    // D236 (ek-use-snapshot-vat): the VAT code and order version frozen when the quantity was recognised. THE
    // field the three-way match reads for the code of what was delivered (null on a line not yet recognised,
    // and on a line recognised before D236, which then follows the order line as before).
    taxCode: r.tax_code ?? null,
    poVersionNo: r.po_version_no ?? null,
    costOverridden: r.cost_overridden === 1,
  };
}

// --- tenant-scoped reads -----------------------------------------------------------------------

function readDoc(ctx: WorkspaceContext, id: unknown): DocRow | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return ctx.store.db
    .prepare('SELECT * FROM goods_receipt_doc WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as DocRow | undefined;
}

/**
 * D236 (ek-gr-multi-po): the orders a receipt carries lines of, header order first. A receipt with no
 * `goods_receipt_doc_po` row (every single-order receipt) carries its header `po_id` alone.
 */
function docPoIds(ctx: WorkspaceContext, doc: DocRow): string[] {
  const rows = ctx.store.db
    .prepare('SELECT po_id FROM goods_receipt_doc_po WHERE workspace_id = ? AND gr_id = ? ORDER BY sort')
    .all(ctx.workspaceId, doc.id) as { po_id: string }[];
  const ids = rows.map((r) => r.po_id);
  return ids.includes(doc.po_id) ? ids : [doc.po_id, ...ids];
}

/** Every order line the receipt may take quantity against, across its orders (§H-TENANT via readPoLines). */
function docPoLines(ctx: WorkspaceContext, doc: DocRow): PoLineRow[] {
  return docPoIds(ctx, doc).flatMap((poId) => readPoLines(ctx, poId));
}

function readDocLines(ctx: WorkspaceContext, grId: string): LineRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM goods_receipt_doc_line WHERE workspace_id = ? AND gr_id = ? ORDER BY line_no, id')
    .all(ctx.workspaceId, grId) as LineRow[];
}

function readEvents(ctx: WorkspaceContext, grId: string): Record<string, unknown>[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, line_id, event_type, reason, actor, created_at
         FROM goods_receipt_doc_event WHERE workspace_id = ? AND gr_id = ? ORDER BY created_at, id`,
    )
    .all(ctx.workspaceId, grId) as {
    id: string;
    line_id: string | null;
    event_type: string;
    reason: string | null;
    actor: string | null;
    created_at: string;
  }[];
  return rows.map((e) => ({
    id: e.id,
    lineId: e.line_id,
    eventType: e.event_type,
    reason: e.reason,
    actor: e.actor,
    createdAt: e.created_at,
  }));
}

interface ItemStockRow {
  id: string;
  track_stock: number;
  tracking_mode: string;
}

function readItemStock(ctx: WorkspaceContext, itemId: string | null): ItemStockRow | undefined {
  if (itemId === null) return undefined;
  return ctx.store.db
    .prepare('SELECT id, track_stock, tracking_mode FROM item WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, itemId) as ItemStockRow | undefined;
}

/**
 * A READ-ONLY MIRROR of J02's own `validateTracking`, for the preview alone.
 *
 * J02 keeps that function private to `movement.ts`, which is not I02's module to widen, so the
 * preview cannot call it. The mirror exists because the alternative is worse: `goodsReceiptPreview`
 * promises "the exact rejection codes a post would refuse with", and a lot-tracked item with no lot
 * previewed `postable:true` and then failed at post with `lot_required`. That is the one thing a
 * preview must never do.
 *
 * THE AUTHORITY IS STILL J02, at post, inside the transaction. Nothing here decides anything: it
 * only predicts. The drift risk that comes with any mirror is answered by the test rather than by
 * hope, `test/procurement/receipt.test.mjs` drives BOTH the preview and the post for every one of
 * these codes and asserts they name the SAME one, so a change to J02's rules reddens this file.
 */
function previewTrackingIssue(
  ctx: WorkspaceContext,
  item: ItemStockRow,
  lotId: string | null,
  serialId: string | null,
  qty: number,
): string | undefined {
  // ORDER IS LOAD-BEARING. `inventoryMove` runs `validateMoveInput` BEFORE `validateTracking`, so
  // when a line trips both (a serial line of quantity 2 on a lot-tracked item with no lot) the post
  // names `invalid_qty`, not `lot_required`. Predicting them the other way round would make this
  // mirror name a code the post does not, which is the same broken promise in the other direction.
  //
  // This rule was the gap that mattered: `goods_receipt_upsert_lines` accepts any integer above
  // zero, so a serial line of 2 sat on the draft, previewed clean, and failed at post. The new
  // serial field in the drawer made it MORE reachable, because the operator mints a serial and
  // leaves the quantity at the open quantity.
  if (serialId !== null && Math.abs(qty) !== 1) return 'invalid_qty';
  const mode = item.tracking_mode;
  if ((mode === 'lot' || mode === 'lot_and_serial') && lotId === null) return 'lot_required';
  if ((mode === 'serial' || mode === 'lot_and_serial') && serialId === null) return 'serial_required';
  if (lotId !== null) {
    const lot = ctx.store.db
      .prepare('SELECT item_id FROM lot WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, lotId) as { item_id: string } | undefined;
    // UNREACHABLE in practice, and deliberately left in rather than dropped: `trackingRefExists` in
    // `goods_receipt_upsert_lines` already refuses an unknown or foreign id with `invalid_reference`
    // at line entry, so no draft can carry one. It mirrors J02 rule for rule anyway, because a
    // mirror with a hole in it is worth less than the line it saves. Not tested, because a test
    // would have to fabricate a row the write path cannot produce.
    if (lot === undefined) return 'not_found';
    if (lot.item_id !== item.id) return 'lot_item_mismatch';
  }
  if (serialId !== null) {
    const serial = ctx.store.db
      .prepare('SELECT item_id, lot_id FROM serial WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, serialId) as { item_id: string; lot_id: string | null } | undefined;
    if (serial === undefined) return 'not_found'; // unreachable, see above
    if (serial.item_id !== item.id) return 'serial_item_mismatch';
    // A serial that carries a lot must move with THAT lot, so the two projections cannot disagree.
    if (lotId !== null && serial.lot_id !== null && serial.lot_id !== lotId) return 'lot_item_mismatch';
  }
  return undefined;
}

function locationExists(ctx: WorkspaceContext, locationId: string): boolean {
  return (
    ctx.store.db
      .prepare('SELECT 1 FROM stock_location WHERE workspace_id = ? AND id = ? AND archived = 0')
      .get(ctx.workspaceId, locationId) !== undefined
  );
}

/**
 * A tenant-scoped existence check for a J01 lot or serial named on a draft line.
 *
 * WHY THE DRAFT CHECKS THESE AT ALL, when J02 validates them again at post. Two reasons, and the
 * second is the one that matters. An unchecked id reached the INSERT and tripped the table's foreign
 * key, so an agent naming a typo'd lot got `unexpected_error` with "FOREIGN KEY constraint failed"
 * out of the generic throw guard instead of a structured rejection it could act on. And a lot
 * belonging to ANOTHER workspace satisfies that foreign key perfectly well, so it was accepted onto
 * the draft and only refused later, at post, by J02's own tenant scoping (§H-TENANT held, but the
 * foreign row sat on the document until then). The `mode` mismatch, the item ownership and the
 * required-when-tracked rules stay J02's, checked at the moment stock actually moves.
 */
function trackingRefExists(ctx: WorkspaceContext, table: 'lot' | 'serial', id: string): boolean {
  // `table` is a closed union, never caller input, so this interpolation cannot carry SQL.
  return ctx.store.db.prepare(`SELECT 1 FROM ${table} WHERE workspace_id = ? AND id = ?`).get(ctx.workspaceId, id) !== undefined;
}

// --- the over-receipt policy -------------------------------------------------------------------

export interface ReceiptConfig {
  allowOverReceipt: boolean;
  /** NULL means NO CAP. A number is an integer percentage of the ORDERED quantity. */
  overReceiptPct: number | null;
  /** D236 (ek-gr-over): the registry value the posture came from. */
  mode: OverReceiptMode;
}

const OVER_RECEIPT_KEY = 'goods_receipts.over_receipt';
const OVER_RECEIPT_PCT_KEY = 'goods_receipts.over_receipt_pct';

function hasStoredSetting(ctx: WorkspaceContext, key: string): boolean {
  return (
    ctx.store.db.prepare('SELECT 1 FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(ctx.workspaceId, key) !==
    undefined
  );
}

function configOfMode(mode: OverReceiptMode, pct: number): ReceiptConfig {
  if (mode === 'refuse') return { allowOverReceipt: false, overReceiptPct: null, mode };
  if (mode === 'cap') return { allowOverReceipt: true, overReceiptPct: pct, mode };
  return { allowOverReceipt: true, overReceiptPct: null, mode: 'accept_flag' };
}

/** The registry posture a legacy `goods_receipt_config` row stands for (U4: the table moves into the registry). */
function modeOfLegacy(allow: number, pct: number | null): OverReceiptMode {
  if (allow !== 1) return 'refuse';
  return pct !== null && pct > 0 ? 'cap' : 'accept_flag';
}

/**
 * D236 U4 (ek-gr-over), the MIGRATE step for generation 29: every stored `goods_receipt_config` row becomes the
 * two registry keys, with one history row each (seat `system`), unless a person already stored the key. A row
 * that equals the default (`accept_flag`) writes nothing. Each moved row is then DELETED from the legacy table, so
 * a later choice of the default on the settings screen (which stores no row, it equals the default) is never
 * shadowed by a stale legacy row. Idempotent: a second run finds no legacy row. The table itself stays (contract
 * later); `readReceiptConfig` still reads it for a book this step has not reached.
 */
export function migrateReceiptConfigToSettings(db: Database): void {
  const at = new Date().toISOString();
  const rows = db.prepare('SELECT workspace_id, allow_over_receipt, over_receipt_pct FROM goods_receipt_config').all() as {
    workspace_id: string;
    allow_over_receipt: number;
    over_receipt_pct: number | null;
  }[];
  const write = (ws: string, key: string, value: string | number): void => {
    if (db.prepare('SELECT 1 FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(ws, key) !== undefined) return;
    const json = JSON.stringify(value);
    db.prepare('INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)').run(ws, key, json, at, 'system');
    db.prepare(
      `INSERT INTO workspace_setting_change
         (id, workspace_id, key, kind, old_value_json, new_value_json, reason, actor, at, seat, via, approved_by, drafted_action_id, capability)
       VALUES (?, ?, ?, 'set', NULL, ?, ?, 'system', ?, 'system', 'direct', NULL, NULL, 'migration')`,
    ).run(`wsc_${randomUUID()}`, ws, key, json, 'D236: the over-receipt posture moved from goods_receipt_config into the settings', at);
  };
  for (const r of rows) {
    const mode = modeOfLegacy(r.allow_over_receipt, r.over_receipt_pct);
    if (mode === 'accept_flag') continue;
    write(r.workspace_id, OVER_RECEIPT_KEY, mode);
    if (mode === 'cap' && r.over_receipt_pct !== null) write(r.workspace_id, OVER_RECEIPT_PCT_KEY, Math.min(100, Math.max(1, r.over_receipt_pct)));
  }
  db.prepare('DELETE FROM goods_receipt_config').run();
}

/**
 * D236 U3 (ek-use-receipt-fx, decision e8), the PIN for generation 29: every workspace with a purchase order when the
 * book migrates keeps today's rule, the order's rate, as an explicit `goods_receipts.fx_rate_at = order` row plus one
 * history row (seat `system`), so nothing moves under a running book. A workspace created later follows the
 * default `receipt_day`. A row a person already stored is kept. Idempotent.
 */
export function pinReceiptFxRateAtOrder(db: Database): void {
  const at = new Date().toISOString();
  const key = 'goods_receipts.fx_rate_at';
  // Only a book that has ordered has a receipt valuation to keep (conditional, like `pinMatchCurrencyBase`).
  const workspaces = db.prepare('SELECT DISTINCT workspace_id AS id FROM purchase_order').all() as { id: string }[];
  for (const { id } of workspaces) {
    if (db.prepare('SELECT 1 FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(id, key) !== undefined) continue;
    db.prepare('INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)').run(id, key, '"order"', at, 'system');
    db.prepare(
      `INSERT INTO workspace_setting_change
         (id, workspace_id, key, kind, old_value_json, new_value_json, reason, actor, at, seat, via, approved_by, drafted_action_id, capability)
       VALUES (?, ?, ?, 'set', NULL, '"order"', ?, 'system', ?, 'system', 'direct', NULL, NULL, 'migration')`,
    ).run(`wsc_${randomUUID()}`, id, key, 'D236: an existing book keeps valuing a receipt at the order rate', at);
  }
}

// --- the order line's price, read in ONE place ---------------------------------------------------

/**
 * D236 seam: the PO line's unit price in the ORDER currency, in whole Rappen (`unit_price_rappen`). Since the micro
 * unit landed (row ek-ch-unit-precision) this is a DISPLAY and per-unit figure only (the stock movement's unit cost):
 * the receipt's VALUE is `receiptValueOf`, pro rata of the stored line totals, so a sub-Rappen price (CHF 0.1235)
 * is never rounded to a whole Rappen before it is multiplied.
 */
export function poLineUnitPriceRappen(line: PoLineRow): number {
  return line.unit_price_rappen;
}

/** D236 seam: the PO line's CHF base unit price at the ORDER's rate, in whole Rappen (per unit, see above). */
export function poLineBaseUnitCostRappen(line: PoLineRow): number {
  return line.unit_price_base_rappen;
}

/**
 * The CHF value of `qty` units received on a line, rounded once (ek-ch-unit-precision): an overriding cost is
 * `qty x` that cost; the receipt-day rate converts the order-currency value of the quantity; else the CHF base of
 * the line total at the order's rate, pro rata. Stored as `goods_receipt_doc_line.value_rappen`.
 *
 * `before` is what the order line had received already: a part delivery is worth the line's value up to it less the value
 * before it, so ten deliveries of 10 of 100 pieces for 142.86 add up to 142.86 and never to ten times 14.29.
 */
export function receiptValueOf(line: PoLineRow, qty: number, cost: ReceiptLineCost, explicit = false, before = 0): number {
  if (cost.overridden || explicit) return qty * cost.cost;
  const rate = cost.basis === 'receipt_day' && cost.fxRate !== null ? parseRate(cost.fxRate) : null;
  const upTo = (n: number): number => (rate !== null ? convertMinor(poLineValue(line, n, 'doc'), rate) : poLineValue(line, n, 'base'));
  return upTo(before + qty) - upTo(before);
}

interface ReceiptLineCost {
  cost: number;
  overridden: boolean;
  fxRate: string | null;
  basis: string | null;
}

/** Is the cost on a stored receipt line one somebody set (an override, or another cost under `free`), not the order's? */
function costSetByHand(line: LineRow, poLine: PoLineRow): boolean {
  if (line.cost_overridden === 1) return true;
  const rate = line.fx_rate_basis === 'receipt_day' && line.fx_rate !== null ? parseRate(line.fx_rate) : null;
  return line.unit_cost_rappen !== (rate !== null ? convertMinor(poLineUnitPriceRappen(poLine), rate) : poLineBaseUnitCostRappen(poLine));
}

/**
 * What a drafted receipt line is worth once `received` of its order line arrived before it. The draft wrote its own guess
 * down; the preview and the post ask again, because another delivery of the same line may have been posted since.
 */
function valueOnReceipt(line: LineRow, poLine: PoLineRow, received: number): number {
  if (line.value_rappen === null || costSetByHand(line, poLine)) return receiptLineValue(line);
  return receiptValueOf(poLine, line.qty, { cost: line.unit_cost_rappen, overridden: false, fxRate: line.fx_rate, basis: line.fx_rate_basis }, false, received);
}

interface ReceiptCost {
  unitCostRappen: number;
  fxRate: string | null;
  basis: 'receipt_day' | 'order' | null;
}

/**
 * D236 (ek-use-receipt-fx): the CHF unit cost a receipt line takes from its order line. A base-currency order
 * has no rate. A foreign order takes the rate of the receipt's own date under `receipt_day` (the default for a
 * new book, OR Art. 960 / 960c: stock enters at its cost on the acquisition day), or the order's stored rate
 * under `order`. A missing rate for the receipt day refuses with A19's own `needs_fx_rate`, never a guess.
 */
function receiptCostOf(ctx: WorkspaceContext, po: PoRow, line: PoLineRow, receivedAt: string): Result | ReceiptCost {
  const fx = resolveFxRate(ctx, { currency: po.currency, date: receivedAt });
  if (!fx.ok) {
    // A currency the order carries but A19 cannot price on that day. Under `order` the stored base wins.
    if (getSetting<string>(ctx, 'goods_receipts.fx_rate_at') === 'order') {
      return { unitCostRappen: poLineBaseUnitCostRappen(line), fxRate: po.fx_rate, basis: 'order' };
    }
    return fx;
  }
  if (po.currency === fx.resolved.baseCurrency) return { unitCostRappen: poLineBaseUnitCostRappen(line), fxRate: null, basis: null };
  if (getSetting<string>(ctx, 'goods_receipts.fx_rate_at') === 'order') {
    return { unitCostRappen: poLineBaseUnitCostRappen(line), fxRate: po.fx_rate, basis: 'order' };
  }
  return { unitCostRappen: convertMinor(poLineUnitPriceRappen(line), fx.resolved.rateScaled), fxRate: fx.resolved.rate, basis: 'receipt_day' };
}

function isCostError(v: Result | ReceiptCost): v is Result {
  return typeof (v as { ok?: unknown }).ok === 'boolean';
}

/**
 * The workspace over-receipt posture (owner decision, 11.08.2026). An absent row means the default:
 * ACCEPT an over-delivery and flag it, with no percentage cap. That default is deliberate. Blocking a
 * receipt at the loading dock does not un-deliver the goods, it only stops the ledger from saying
 * they arrived, and a discrepancy that is recorded is one a buyer can act on while a refusal is one
 * somebody works around. A workspace that genuinely wants a hard ceiling sets `allowOverReceipt`
 * false (block at the ordered quantity) or names an `overReceiptPct` (block above the tolerance).
 */
export function readReceiptConfig(ctx: WorkspaceContext): ReceiptConfig {
  // D236 (ek-gr-over): the registry is the one truth. A legacy `goods_receipt_config` row is read only while no
  // setting is stored (the U4 expand phase: generation 29's `migrateReceiptConfigToSettings` moves it over).
  if (!hasStoredSetting(ctx, OVER_RECEIPT_KEY)) {
    const row = ctx.store.db
      .prepare('SELECT allow_over_receipt, over_receipt_pct FROM goods_receipt_config WHERE workspace_id = ?')
      .get(ctx.workspaceId) as { allow_over_receipt: number; over_receipt_pct: number | null } | undefined;
    if (row !== undefined) {
      const mode = modeOfLegacy(row.allow_over_receipt, row.over_receipt_pct);
      return configOfMode(mode, row.over_receipt_pct ?? 0);
    }
  }
  const stored = getSetting<string>(ctx, OVER_RECEIPT_KEY);
  const mode: OverReceiptMode = (OVER_RECEIPT_MODES as readonly string[]).includes(stored) ? (stored as OverReceiptMode) : 'accept_flag';
  return configOfMode(mode, getSetting<number>(ctx, OVER_RECEIPT_PCT_KEY));
}

/**
 * The open quantity, and the ceiling above which a receipt is REFUSED rather than flagged.
 *
 * `ceiling === null` means uncapped: anything above `open` is accepted and recorded as an exception.
 * `Math.floor` on the tolerance so a percentage can never round UP into a quantity the policy did not
 * grant, and integer arithmetic throughout (P2's discipline applied to quantity).
 */
function receiveCeiling(
  ordered: number,
  received: number,
  cfg: ReceiptConfig,
): { open: number; ceiling: number | null } {
  const open = ordered - received;
  if (!cfg.allowOverReceipt) return { open, ceiling: open };
  if (cfg.overReceiptPct === null || cfg.overReceiptPct <= 0) return { open, ceiling: null };
  return { open, ceiling: open + Math.floor((ordered * cfg.overReceiptPct) / 100) };
}

/**
 * The rejection an over-quantity earns, or undefined when it is accepted (and therefore FLAGGED).
 * Kept in one place so the preview reports exactly what the post would refuse with.
 */
function overQuantityRefusal(qty: number, ceiling: number | null, cfg: ReceiptConfig): string | undefined {
  if (ceiling === null || qty <= ceiling) return undefined;
  return cfg.allowOverReceipt ? 'over_receipt' : 'qty_exceeds_open';
}

// --- numbering and the append-only event trail -------------------------------------------------

/** A gap-free per-year series, the I00 / A10 numbering shape: GR-YYYY-NNNN. */
function nextNumber(ctx: WorkspaceContext, now: string): string {
  const year = bookYearOf(ctx, now);
  const prefix = `GR-${year}-`;
  // K0 fix-number-max: the numeric maximum of the sequence part, never the text order (GR-2026-9999 < GR-2026-10000).
  return nextInSeries(ctx, 'goods_receipt_doc', prefix);
}

/**
 * The A03 audit ACTION each I02 event maps to. The document's own `event_type` vocabulary is I02's
 * (it names line-level decisions the audit chain has no word for), but the hash-chained log speaks
 * the shared vocabulary in `app/src/surfaces/Periods/audit-vocabulary.ts`, and every word below
 * already means there exactly what it means here. Minting `received` / `accepted` synonyms would
 * split that vocabulary for no gain.
 */
const AUDIT_ACTION_FOR_EVENT: Record<ReceiptEventType, string> = {
  created: 'create',
  line_changed: 'update',
  posted: 'post',
  accepted: 'approve',
  rejected: 'reject',
  reversed: 'reverse',
  cancelled: 'cancel',
  // A25's word, and it is the right one: nothing is undone and nothing is refused, the receipt is
  // merely marked as carrying a discrepancy until somebody deals with the supplier.
  over_receipt: 'flag',
  // D236: a line valued at a cost the person set over the order's is a change of the record (`update`); the
  // closed rest is the order's `close`.
  cost_override: 'update',
  rest_closed: 'close',
};

function recordEvent(
  ctx: WorkspaceContext,
  grId: string,
  lineId: string | null,
  eventType: ReceiptEventType,
  reason: string | null,
): void {
  ctx.store.db
    .prepare(
      `INSERT INTO goods_receipt_doc_event (id, workspace_id, gr_id, line_id, event_type, reason, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ctx.ids.next('grev'), ctx.workspaceId, grId, lineId, eventType, reason, ctx.actor, ctx.clock.now());
  // §H-AUDIT also reaches A03's hash-chained log, so a receipt shows up in the audit trail beside the
  // documents it will later be matched against.
  ctx.audit.record({
    entityKind: 'goods_receipt',
    entityId: grId,
    action: AUDIT_ACTION_FOR_EVENT[eventType],
    actor: ctx.actor,
    at: ctx.clock.now(),
  });
}

function touchDoc(ctx: WorkspaceContext, grId: string): void {
  ctx.store.db
    .prepare('UPDATE goods_receipt_doc SET updated_at = ? WHERE workspace_id = ? AND id = ?')
    .run(ctx.clock.now(), ctx.workspaceId, grId);
}

// --- the shared received-quantity trail (D02's goods_receipt / goods_receipt_line) --------------

/**
 * Open one trail HEADER for a recognition (or reversal) batch. D02's `goods_receipt` is the table
 * `costing.ts` dates a project's received quantity from and `purchaseOrders.ts` lists a PO's receipts
 * off, so an I02 recognition appends to it rather than living beside it. `received_at` is the
 * document's own date, never "now", so the dated derivation and the movement agree.
 */
function openTrailHeader(ctx: WorkspaceContext, doc: DocRow, locationId: string, label: string, poId: string = doc.po_id): string {
  const trailId = ctx.ids.next('rcpt');
  ctx.store.db
    .prepare(
      `INSERT INTO goods_receipt (id, workspace_id, po_id, location_id, received_at, note, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(trailId, ctx.workspaceId, poId, locationId, doc.received_at, `${label} ${doc.number}`, null, ctx.clock.now());
  return trailId;
}

/**
 * D236 (ek-gr-multi-po): one trail header per ORDER, opened on first use. D02's `goods_receipt` names one
 * `po_id`, and `purchaseOrders.ts` lists a PO's receipts off it, so a receipt that carries two orders writes
 * one header for each, never one header naming the wrong order. A single-order receipt opens exactly one, as
 * before.
 */
function trailHeaders(ctx: WorkspaceContext, doc: DocRow, locationId: string, label: string): (poId: string) => string {
  const opened = new Map<string, string>();
  return (poId) => {
    let id = opened.get(poId);
    if (id === undefined) {
      id = openTrailHeader(ctx, doc, locationId, label, poId);
      opened.set(poId, id);
    }
    return id;
  };
}

/** One trail LINE. `qty` is signed: positive on recognition, negative on the compensating reversal. */
function appendTrailLine(
  ctx: WorkspaceContext,
  trailId: string,
  poLineId: string,
  qty: number,
  movementId: string | null,
): string {
  const id = ctx.ids.next('rcptl');
  ctx.store.db
    .prepare(
      `INSERT INTO goods_receipt_line (id, workspace_id, receipt_id, po_line_id, qty, stock_movement_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, trailId, poLineId, qty, movementId);
  return id;
}

// --- input validation --------------------------------------------------------------------------

function requireKey(idempotencyKey: unknown): Result | undefined {
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  return undefined;
}


// --- goods_receipt_create ----------------------------------------------------------------------

export interface GoodsReceiptCreateInput {
  poId?: string;
  receivedAt?: string;
  expectedAt?: string | null;
  defaultLocationId?: string | null;
  note?: string | null;
  /**
   * D236 (ek-gr-multi-po): further orders of the SAME supplier this one delivery also carries. Only while
   * `goods_receipts.multi_po` is on (`multi_po_off` otherwise); `poId` stays the header order.
   */
  poIds?: string[];
  /** D236 (ek-gr-dn-ref): the supplier's delivery-note number. */
  supplierDeliveryNote?: string | null;
  /** D236 (ek-gr-carrier): who delivered and the shipment number. */
  carrier?: string | null;
  tracking?: string | null;
  idempotencyKey?: string;
}

const TEXT_MAX = 200;

/** A short optional text field: trimmed, empty means none, too long is `invalid_input`. */
function optionalText(v: unknown, field: string): { value: string | null } | { refusal: Result } {
  if (v === undefined || v === null) return { value: null };
  if (typeof v !== 'string') return { refusal: err('invalid_input', { field }) };
  const t = v.trim();
  if (t.length > TEXT_MAX) return { refusal: err('invalid_input', { field, maxLength: TEXT_MAX }) };
  return { value: t.length === 0 ? null : t };
}

/**
 * Open a DRAFT goods receipt against an open purchase order (US-I02.1). Nothing physical happens
 * here: no movement, no PO quantity change. The `received_at` given here is THE date the whole
 * document will later post at, so the period guard runs now as well as at post: a draft that could
 * never be posted is a trap, not a convenience.
 */
export function goodsReceiptCreate(ctx: WorkspaceContext, input: GoodsReceiptCreateInput): Result {
  return goodsReceiptCreateAt(ctx, input, undefined);
}

/**
 * `goodsReceiptCreate` at a composite's own instant (engine-book-day: one clock read per act). `receipt_record`
 * reads the clock once for its default receipt day and passes that instant, so the GR number year cannot fall on
 * the other side of local midnight. Not reachable from a verb's input: no caller can choose the instant.
 */
export function goodsReceiptCreateAt(ctx: WorkspaceContext, input: GoodsReceiptCreateInput, at: string | undefined): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const keyErr = requireKey(input.idempotencyKey);
  if (keyErr !== undefined) return keyErr;

  const run = (): Result => {
    // D236 (ek-gr-multi-po): `poId` is the header order; `poIds` may add further orders of the same supplier.
    const poId = typeof input.poId === 'string' && input.poId.length > 0 ? input.poId : Array.isArray(input.poIds) ? input.poIds[0] : input.poId;
    const po = readPo(ctx, poId);
    if (po === undefined) return poNotFound(poId);
    // `sent` is the normal state. `received` is STILL admissible, and the reason changed on
    // 11.08.2026: a reversal now walks the order back to `sent` itself (the widened D02 edge), so
    // that is no longer why. What remains is I01: `po_amendment_apply` may RAISE an ordered quantity
    // on a PO whose status is already `received` and does not touch the status, so a `received` order
    // can legitimately carry open quantity. `nothing_open` below is what actually governs; the status
    // check only keeps a draft, closed or cancelled order out.
    if (po.status !== 'sent' && po.status !== 'received') {
      return err('invalid_transition', { poId: po.id, status: po.status });
    }
    // D236 W3PO hook (ek-blanket): an agreement is only called off, never received.
    if (poKindOf(po) === 'blanket') return err('blanket_not_receivable', { poId: po.id });
    const held = poHoldRefusal(ctx, po, 'receive');
    if (held !== null) return held;

    const receivedAt = typeof input.receivedAt === 'string' ? input.receivedAt.slice(0, 10) : '';
    if (!isCalendarDate(receivedAt)) return err('invalid_input', { field: 'receivedAt' });
    const expectedAt =
      typeof input.expectedAt === 'string' && input.expectedAt.length > 0 ? input.expectedAt.slice(0, 10) : null;
    if (expectedAt !== null && !isCalendarDate(expectedAt)) return err('invalid_input', { field: 'expectedAt' });

    // §H-PERIOD (d): the period the receipt BELONGS to, checked from the document's own date.
    const periodOpen = ctx.periods.assertOpen(receivedAt);
    if (!periodOpen.ok) return periodOpen;

    // D236 (ek-gr-multi-po): the further orders, each checked like the header order and fenced to its supplier.
    const extra = Array.isArray(input.poIds) ? [...new Set(input.poIds.filter((id) => id !== po.id))] : [];
    if (extra.length > 0 && getSetting<boolean>(ctx, 'goods_receipts.multi_po') !== true) {
      return err('multi_po_off', { poIds: extra });
    }
    const orders: PoRow[] = [po];
    for (const id of extra) {
      const other = readPo(ctx, id);
      if (other === undefined) return poNotFound(id);
      if (other.status !== 'sent' && other.status !== 'received') return err('invalid_transition', { poId: other.id, status: other.status });
      if (poKindOf(other) === 'blanket') return err('blanket_not_receivable', { poId: other.id });
      const otherHeld = poHoldRefusal(ctx, other, 'receive');
      if (otherHeld !== null) return otherHeld;
      if (other.supplier_contact_id !== po.supplier_contact_id) {
        return err('supplier_mismatch', { poId: other.id, supplierContactId: other.supplier_contact_id, expected: po.supplier_contact_id });
      }
      orders.push(other);
    }

    const lines = orders.flatMap((o) => readPoLines(ctx, o.id));
    if (!lines.some((l) => l.qty - l.received_qty > 0)) return err('nothing_open', { poId: po.id });

    let locationId: string;
    if (typeof input.defaultLocationId === 'string' && input.defaultLocationId.length > 0) {
      if (!locationExists(ctx, input.defaultLocationId)) {
        return err('invalid_reference', { locationId: input.defaultLocationId });
      }
      locationId = input.defaultLocationId;
    } else {
      // D236 (ek-po-location): the order's own receiving location, when it names one that still takes
      // goods in; `defaultLocationId` above is the per-call override. Otherwise a single-location
      // workspace never has to name one: J00's race-safe MAIN / DEFAULT pair is seated on demand,
      // exactly as D01's `stock_move` defaults an omitted location.
      const ordered = (po as PoRow & { location_id?: string | null }).location_id;
      locationId =
        typeof ordered === 'string' && ordered.length > 0 && locationExists(ctx, ordered) ? ordered : ensureDefaultLocation(ctx).locationId;
    }

    const dn = optionalText(input.supplierDeliveryNote, 'supplierDeliveryNote');
    if ('refusal' in dn) return dn.refusal;
    const carrier = optionalText(input.carrier, 'carrier');
    if ('refusal' in carrier) return carrier.refusal;
    const tracking = optionalText(input.tracking, 'tracking');
    if ('refusal' in tracking) return tracking.refusal;

    const id = ctx.ids.next('grdoc');
    const now = at ?? ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO goods_receipt_doc
           (id, workspace_id, number, status, po_id, supplier_contact_id, received_at, expected_at,
            default_location_id, note, created_at, created_by, updated_at, idempotency_key,
            supplier_delivery_note, carrier, tracking)
         VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ctx.workspaceId,
        nextNumber(ctx, now),
        po.id,
        po.supplier_contact_id,
        receivedAt,
        expectedAt,
        locationId,
        input.note ?? null,
        now,
        ctx.actor,
        now,
        input.idempotencyKey ?? null,
        dn.value,
        carrier.value,
        tracking.value,
      );
    if (orders.length > 1) {
      const add = ctx.store.db.prepare('INSERT INTO goods_receipt_doc_po (workspace_id, gr_id, po_id, sort) VALUES (?, ?, ?, ?)');
      orders.forEach((o, i) => add.run(ctx.workspaceId, id, o.id, i));
    }
    recordEvent(ctx, id, null, 'created', null);
    return ok(detailOf(ctx, id));
  };

  return runTx(ctx, 'goods_receipt_create', input.idempotencyKey, run);
}

/** The document + its lines + its append-only decision trail: the one shape every write returns. */
function detailOf(ctx: WorkspaceContext, grId: string): Record<string, unknown> {
  const doc = readDoc(ctx, grId) as DocRow;
  return {
    goodsReceipt: {
      ...mapDoc(doc),
      // D236 (ek-gr-multi-po): every order the receipt carries, the header order first.
      poIds: docPoIds(ctx, doc),
      lines: readDocLines(ctx, grId).map((l) => mapLine(ctx, l)),
      events: readEvents(ctx, grId),
    },
  };
}

// --- goods_receipt_upsert_lines ----------------------------------------------------------------

export interface ReceiptLineOpInput {
  op?: string;
  lineId?: string;
  poLineId?: string;
  qty?: number;
  locationId?: string | null;
  lotId?: string | null;
  serialId?: string | null;
  unitCostRappen?: number;
  inspectionStatus?: string;
  note?: string | null;
}

export interface GoodsReceiptUpsertLinesInput {
  grId?: string;
  ops?: ReceiptLineOpInput[];
  /**
   * D236 (ek-gr-cost-override, D172 per-call override): under `goods_receipts.cost_override = override` a line
   * whose `unitCostRappen` differs from the order's cost is accepted only with this flag, and each such line
   * writes a `cost_override` event. Denylisted for automation rules.
   */
  costOverride?: boolean;
  /** The reason for the override, optional (D204); recorded on the event when given. */
  costReason?: string;
  idempotencyKey?: string;
}

/**
 * Add, change or remove draft lines (US-I02.2). DRAFT ONLY: a posted document is immutable, and the
 * correction for a posted mistake is a reversal, never an edit (invariant b). Line-level validation
 * that depends on the LIVE purchase order (open quantity, over-receipt) is deliberately NOT binding
 * here: it is what `goods_receipt_preview` reports and what `goods_receipt_post` enforces against the
 * order as it stands at the moment stock actually moves.
 */
export function goodsReceiptUpsertLines(ctx: WorkspaceContext, input: GoodsReceiptUpsertLinesInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const keyErr = requireKey(input.idempotencyKey);
  if (keyErr !== undefined) return keyErr;

  const run = (): Result => {
    const doc = readDoc(ctx, input.grId);
    if (doc === undefined) return err('not_found', { grId: input.grId });
    if (doc.status !== 'draft') return err('invalid_transition', { grId: doc.id, status: doc.status });

    const ops = Array.isArray(input.ops) ? input.ops : [];
    if (ops.length === 0) return err('invalid_input', { field: 'ops' });

    // D236 (ek-gr-multi-po): the order lines of every order the receipt carries (one order unless the setting is on).
    const poLines = new Map(docPoLines(ctx, doc).map((l) => [l.id, l]));
    const existing = new Map(readDocLines(ctx, doc.id).map((l) => [l.id, l]));
    let nextLineNo = readDocLines(ctx, doc.id).reduce((m, l) => Math.max(m, l.line_no), 0) + 1;
    const orders = new Map<string, PoRow>();
    const orderOf = (poId: string): PoRow => {
      let po = orders.get(poId);
      if (po === undefined) {
        po = readPo(ctx, poId) as PoRow;
        orders.set(poId, po);
      }
      return po;
    };
    const costMode = getSetting<string>(ctx, 'goods_receipts.cost_override');
    const costReason = typeof input.costReason === 'string' && input.costReason.trim().length > 0 ? input.costReason.trim() : null;

    /**
     * D236 (ek-gr-cost-override): the cost a line takes, and whether it is an override. No explicit cost, or one
     * equal to the order's, is the order's cost. A different one is refused under `refuse`, needs the per-call
     * `costOverride` under `override` (refused `cost_override_required` without it), and passes under `free`.
     */
    const costFor = (
      poLine: PoLineRow,
      explicit: number | undefined,
      current: { cost: number; overridden: boolean; fxRate: string | null; basis: string | null; explicit?: boolean } | undefined,
    ): Result | { cost: number; overridden: boolean; fxRate: string | null; basis: string | null; explicit?: boolean } => {
      // A change that names no cost keeps what the line has (an override stays an override), and needs no rate.
      if (explicit === undefined && current !== undefined) return current;
      const orderCost = receiptCostOf(ctx, orderOf(poLine.po_id), poLine, doc.received_at);
      if (isCostError(orderCost)) return orderCost;
      if (explicit === undefined) {
        return { cost: orderCost.unitCostRappen, overridden: false, fxRate: orderCost.fxRate, basis: orderCost.basis };
      }
      if (explicit === orderCost.unitCostRappen) return { cost: explicit, overridden: false, fxRate: orderCost.fxRate, basis: orderCost.basis };
      // Re-sending the cost a line already carries changes nothing, so it needs no second override.
      if (current !== undefined && explicit === current.cost) return current;
      if (costMode === 'refuse' || (costMode === 'override' && input.costOverride !== true)) {
        return err('cost_override_required', {
          poLineId: poLine.id,
          orderCostRappen: orderCost.unitCostRappen,
          unitCostRappen: explicit,
          mode: costMode,
        });
      }
      // `explicit`: the line is worth qty x this cost (under `free` too, where it is no recorded override).
      return { cost: explicit, overridden: costMode === 'override', fxRate: orderCost.fxRate, basis: orderCost.basis, explicit: true };
    };

    for (const op of ops) {
      if (!isReceiptLineOp(op.op)) return err('invalid_input', { field: 'op', op: op.op });

      if (op.op === 'remove') {
        const line = typeof op.lineId === 'string' ? existing.get(op.lineId) : undefined;
        if (line === undefined) return err('not_found', { lineId: op.lineId });
        ctx.store.db
          .prepare('DELETE FROM goods_receipt_doc_line WHERE workspace_id = ? AND id = ?')
          .run(ctx.workspaceId, line.id);
        existing.delete(line.id);
        recordEvent(ctx, doc.id, line.id, 'line_changed', 'remove');
        continue;
      }

      const inspection = op.inspectionStatus ?? 'none';
      if (!isReceiptInspectionStatus(inspection) || !RECEIPT_DRAFT_INSPECTION_STATUSES.includes(inspection)) {
        // `accepted` / `rejected` are DECISIONS with an actor attached, reachable only through the
        // accept / reject verbs. Letting one arrive as a data field would put a quality decision in
        // the document with nobody's name on it.
        return err('invalid_input', { field: 'inspectionStatus', inspectionStatus: op.inspectionStatus });
      }

      if (typeof op.qty !== 'number' || !Number.isInteger(op.qty) || op.qty <= 0) {
        return err('invalid_qty', { qty: op.qty });
      }
      if (op.unitCostRappen !== undefined && (!Number.isInteger(op.unitCostRappen) || op.unitCostRappen < 0)) {
        return err('invalid_input', { field: 'unitCostRappen' });
      }

      let locationId: string | null;
      if (typeof op.locationId === 'string' && op.locationId.length > 0) {
        if (!locationExists(ctx, op.locationId)) return err('invalid_reference', { locationId: op.locationId });
        locationId = op.locationId;
      } else {
        // D00 G3 (use-site, US-D00.45): the receipt's warehouse row of the item names its standard bin while
        // `items.site_records` is on; off, or no bin: the receipt's default location, exactly as before.
        const lineItem = typeof op.poLineId === 'string' ? poLines.get(op.poLineId)?.item_id : undefined;
        // D354 buy-places: a line of the order with a place of its own arrives there, not at the receipt's.
        const ordered = poLines.get((op.op === 'change' && typeof op.lineId === 'string' ? existing.get(op.lineId)?.po_line_id : op.poLineId) ?? '');
        const own = ordered === undefined ? null : placeOf(ordered);
        const standing = op.op === 'change' && own !== null && typeof op.lineId === 'string' ? (existing.get(op.lineId)?.location_id ?? null) : null;
        // Its place is archived since: where the goods are is said, never guessed.
        if (standing === null && own !== null && !locationExists(ctx, own)) return err('line_place_differs', { poLineId: ordered?.id, orderedLocationId: own, locationId: null, reason: 'archived' });
        // Another quantity on a line already received somewhere: it stays there.
        locationId = standing !== null
          ? standing
          : own !== null
            ? (siteBinFor(ctx, ordered?.item_id, { locationId: own }) ?? own)
            : (siteBinFor(ctx, lineItem, { locationId: doc.default_location_id }) ?? doc.default_location_id);
      }

      // The J01 references get the same treatment as the location, and for the same two reasons: an
      // unknown id is ordinary bad input and deserves a structured refusal rather than a foreign-key
      // throw, and a lot or serial from ANOTHER workspace satisfies the foreign key and must not be
      // storable on this document (§H-TENANT at the point of entry, not only at post).
      const lotId = op.lotId ?? null;
      if (lotId !== null && !trackingRefExists(ctx, 'lot', lotId)) return err('invalid_reference', { lotId });
      const serialId = op.serialId ?? null;
      if (serialId !== null && !trackingRefExists(ctx, 'serial', serialId)) return err('invalid_reference', { serialId });

      if (op.op === 'change') {
        const line = typeof op.lineId === 'string' ? existing.get(op.lineId) : undefined;
        if (line === undefined) return err('not_found', { lineId: op.lineId });
        const linePo = poLines.get(line.po_line_id);
        if (linePo === undefined) return err('invalid_reference', { poLineId: line.po_line_id });
        const cost = costFor(linePo, op.unitCostRappen, {
          cost: line.unit_cost_rappen,
          overridden: line.cost_overridden === 1,
          fxRate: line.fx_rate,
          basis: line.fx_rate_basis,
          // A cost set by hand (an override, or a different cost under `free`): the stored value is qty x that cost.
          explicit: costSetByHand(line, linePo),
        });
        if ('ok' in cost) return cost;
        ctx.store.db
          .prepare(
            `UPDATE goods_receipt_doc_line
                SET qty = ?, location_id = ?, lot_id = ?, serial_id = ?, unit_cost_rappen = ?,
                    inspection_status = ?, note = ?, fx_rate = ?, fx_rate_basis = ?, cost_overridden = ?, value_rappen = ?
              WHERE workspace_id = ? AND id = ?`,
          )
          .run(
            op.qty,
            locationId,
            lotId,
            serialId,
            cost.cost,
            inspection,
            op.note ?? line.note,
            cost.fxRate,
            cost.basis,
            cost.overridden ? 1 : 0,
            receiptValueOf(linePo, op.qty, cost, cost.explicit === true, linePo.received_qty),
            ctx.workspaceId,
            line.id,
          );
        recordEvent(ctx, doc.id, line.id, 'line_changed', 'change');
        if (cost.overridden && op.unitCostRappen !== undefined && op.unitCostRappen !== line.unit_cost_rappen) {
          recordEvent(ctx, doc.id, line.id, 'cost_override', costReason);
        }
        continue;
      }

      // add
      const poLine = typeof op.poLineId === 'string' ? poLines.get(op.poLineId) : undefined;
      if (poLine === undefined) return err('invalid_reference', { poLineId: op.poLineId });
      // The CHF BASE unit cost (§H-FX), so a foreign-currency PO values stock in one currency, at the rate
      // `goods_receipts.fx_rate_at` names (D236), or the overriding cost under the per-call override.
      const cost = costFor(poLine, op.unitCostRappen, undefined);
      if ('ok' in cost) return cost;
      const id = ctx.ids.next('grln');
      ctx.store.db
        .prepare(
          `INSERT INTO goods_receipt_doc_line
             (id, workspace_id, gr_id, po_id, po_line_id, item_id, description, line_no, qty,
              unit_cost_rappen, location_id, lot_id, serial_id, inspection_status, billed_qty, note,
              fx_rate, fx_rate_basis, cost_overridden, value_rappen)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          ctx.workspaceId,
          doc.id,
          // The line's OWN order (I02 §0: every line keeps its po_id), the header's for a single-order receipt.
          poLine.po_id,
          poLine.id,
          poLine.item_id,
          poLine.description,
          nextLineNo,
          op.qty,
          cost.cost,
          locationId,
          lotId,
          serialId,
          inspection,
          op.note ?? null,
          cost.fxRate,
          cost.basis,
          cost.overridden ? 1 : 0,
          receiptValueOf(poLine, op.qty, cost, cost.explicit === true, poLine.received_qty),
        );
      nextLineNo += 1;
      recordEvent(ctx, doc.id, id, 'line_changed', 'add');
      if (cost.overridden) recordEvent(ctx, doc.id, id, 'cost_override', costReason);
    }

    touchDoc(ctx, doc.id);
    return ok(detailOf(ctx, doc.id));
  };

  return runTx(ctx, 'goods_receipt_upsert_lines', input.idempotencyKey, run);
}

// --- goods_receipt_preview (PURE) --------------------------------------------------------------

/**
 * The impact preview (US-I02.2): what posting this draft WOULD do, evaluated against the live
 * purchase order. Writes nothing and is safe to call repeatedly. The `issues` arrays carry exactly
 * the codes `goods_receipt_post` would refuse with, so the Studio can disable Post for a stated
 * reason rather than letting a click fail: per line the quantity, location and J01 tracking
 * refusals, and on the document itself the §H-PERIOD one, which is not a property of any single
 * line. Both feed `postable`.
 *
 * THAT LAST SENTENCE USED TO BE FALSE, and the case is routine rather than exotic. Two doc lines
 * against ONE `po_line` (two lots, two locations, two serials from one delivery) were each evaluated
 * against the same stored `received_qty`, while `recogniseLines` re-reads `po_line` per line INSIDE
 * the transaction and therefore sees line one's increment before it judges line two. So a draft of
 * 5 + 5 against an open 8 previewed clean and posted `qty_exceeds_open`, and under the accept-and-flag
 * posture the same draft previewed no exception while the post recorded one. The post is right; the
 * preview was wrong. `consumed` below is the fix: a running per-`po_line_id` tally, applied in the
 * same line order the post uses, so the two agree line for line.
 */
export function goodsReceiptPreview(ctx: WorkspaceContext, input: { grId?: string }): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;

  const doc = readDoc(ctx, input.grId);
  if (doc === undefined) return err('not_found', { grId: input.grId });

  const cfg = readReceiptConfig(ctx);
  const poLines = new Map(docPoLines(ctx, doc).map((l) => [l.id, l]));
  // §H-PERIOD is a DOCUMENT-level refusal, so it is reported on the document rather than per line:
  // a period sealed after the draft was opened makes the whole receipt unpostable, and a preview
  // that stayed `postable:true` through it was lying about exactly the guard invariant (d) exists
  // to hold.
  const periodOpen = ctx.periods.assertOpen(doc.received_at);
  const documentIssues: string[] = periodOpen.ok || doc.status !== 'draft' ? [] : ['period_locked'];
  // Same order as `readDocLines` gives `recogniseLines` (line_no, id), which is what makes the
  // cumulative tally below mirror the transaction rather than merely approximate it.
  const lines = readDocLines(ctx, doc.id);

  let valueRappen = 0;
  const consumed = new Map<string, number>();
  const rows = lines.map((line) => {
    const poLine = poLines.get(line.po_line_id);
    const ordered = poLine?.qty ?? 0;
    // A line that is booked stands in the order's received quantity already, and one of a receipt nobody will post never
    // gets there: neither is judged against the open quantity again (4 of 4 that arrived are not 4 too many).
    if (line.recognised_at !== null || doc.status === 'cancelled' || doc.status === 'reversed') {
      const received = poLine?.received_qty ?? 0;
      if (RECOGNISED_INSPECTION_STATUSES.includes(line.inspection_status)) valueRappen += receiptLineValue(line);
      return {
        lineId: line.id, poLineId: line.po_line_id, itemId: line.item_id, description: line.description,
        ordered, alreadyReceived: received, open: Math.max(ordered - received, 0), ceiling: null, proposed: line.qty, resultingReceived: received,
        unitCostRappen: line.unit_cost_rappen, inspectionStatus: line.inspection_status, movesStock: false,
        overReceipt: line.over_receipt_qty > 0, overReceiptQty: line.over_receipt_qty, issues: [],
      };
    }
    // What the order will have received by the time the post reaches THIS line: what is stored, plus
    // what the earlier lines of this same receipt have already taken off the same order line.
    const alreadyReceived = (poLine?.received_qty ?? 0) + (consumed.get(line.po_line_id) ?? 0);
    const { open, ceiling } = receiveCeiling(ordered, alreadyReceived, cfg);
    const recognises = RECOGNISED_INSPECTION_STATUSES.includes(line.inspection_status);
    const issues: string[] = [];
    const refusal = poLine === undefined || !recognises ? undefined : overQuantityRefusal(line.qty, ceiling, cfg);
    if (poLine === undefined) issues.push('invalid_reference');
    else if (refusal !== undefined) issues.push(refusal);
    const item = readItemStock(ctx, line.item_id);
    const stocked = item !== undefined && item.track_stock === 1;
    if (recognises && stocked && line.location_id === null) issues.push('location_required');
    // What J02 would refuse this movement with: a lot- or serial-tracked item missing its
    // identifier, or one naming a lot/serial that belongs to a different item. Predicted here so
    // Studio can say WHY Post is unavailable; decided for real by J02 at post.
    if (recognises && stocked && item !== undefined) {
      const trackingIssue = previewTrackingIssue(ctx, item, line.lot_id, line.serial_id, poLine === undefined ? line.qty : stockQtyOf(ctx, poLine.id, line.qty, 0).qty);
      if (trackingIssue !== undefined) issues.push(trackingIssue);
    }
    // D299: the site rule the post's movement meets (a `not_kept` warehouse, a `refuse` purchase block), asked of the
    // same chokepoint with no override ask, so it reads and writes nothing (no audit row). A drop-ship line moves no
    // stock. The post may still pass with the audited override (`overrideBlock`) where `items.blocks.override` is on.
    let siteBlock: { code: string; itemId: string; warehouseId: string | null; locationId: string; overrideAskable: boolean } | null = null;
    if (recognises && stocked && poLine !== undefined && line.location_id !== null && !dropshipLineOf(ctx, poLine.id).dropship) {
      const site = decideSiteMovement(ctx, { itemId: line.item_id as string, locationId: line.location_id, qty: line.qty, reversesMovementId: null });
      if ('refusal' in site) {
        const r = site.refusal as { error?: string; warehouseId?: string };
        const code = r.error ?? 'item_not_kept_here';
        issues.push(code);
        // The offer follows the caller's own right (critic INFO): `assert` only reads, it writes no audit row.
        const mode = getSetting<string>(ctx, 'items.blocks.override');
        siteBlock = { code, itemId: line.item_id as string, warehouseId: r.warehouseId ?? null, locationId: line.location_id, overrideAskable: (mode === 'by_right' || mode === 'by_right_reason') && ctx.capabilities.assert('override_item_block').ok };
      }
    }
    if (recognises) valueRappen += poLine === undefined ? receiptLineValue(line) : valueOnReceipt(line, poLine, alreadyReceived);
    // An over-delivery WITHIN the policy is not an issue: it posts, and it is recorded. `issues` is
    // reserved for what the post would actually refuse, so a Studio that greys out Post on a
    // non-empty `issues` stays correct without knowing the policy.
    const overQty = recognises && poLine !== undefined && refusal === undefined ? Math.max(line.qty - open, 0) : 0;
    // A line the post would REFUSE consumes nothing, because the post never gets past it: the whole
    // receipt rolls back. Anything it would recognise raises the tally for the lines behind it.
    if (recognises && poLine !== undefined && refusal === undefined) {
      consumed.set(line.po_line_id, (consumed.get(line.po_line_id) ?? 0) + line.qty);
    }
    return {
      lineId: line.id,
      poLineId: line.po_line_id,
      itemId: line.item_id,
      description: line.description,
      ordered,
      alreadyReceived,
      open,
      ceiling,
      proposed: line.qty,
      resultingReceived: recognises ? alreadyReceived + line.qty : alreadyReceived,
      unitCostRappen: line.unit_cost_rappen,
      inspectionStatus: line.inspection_status,
      // A non-stock or free-text line advances the ordered quantity and mints NO movement: there is
      // nothing physical to move (spec §2 US-I02.7).
      movesStock: recognises && stocked,
      overReceipt: overQty > 0,
      overReceiptQty: overQty,
      issues,
      // D299: the refusing site of this line; absent when none refuses (keys off, no rule: the answer of today, D278).
      ...(siteBlock !== null ? { siteBlock } : {}),
    };
  });

  // D236 (ek-gr-short): what the ORDER would still have open once this receipt posts, the figure the post's
  // "keep the rest open / close the rest" choice is about. 0 means the delivery completes the order.
  let restOpenQty = 0;
  for (const pl of poLines.values()) restOpenQty += Math.max(pl.qty - pl.received_qty - (consumed.get(pl.id) ?? 0), 0);

  return ok({
    grId: doc.id,
    number: doc.number,
    status: doc.status,
    receivedAt: doc.received_at,
    allowOverReceipt: cfg.allowOverReceipt,
    overReceiptPct: cfg.overReceiptPct,
    overReceiptMode: cfg.mode,
    hasOverReceipt: doc.has_over_receipt === 1,
    valueRappen,
    restOpenQty,
    lines: rows,
    issues: documentIssues,
    postable:
      doc.status === 'draft' && documentIssues.length === 0 && rows.length > 0 && rows.every((r) => r.issues.length === 0),
  });
}

// --- the shared recognition path (post + accept) ------------------------------------------------

/**
 * Recognise a set of lines: for each, write the J02 movement (when the item is stock-tracked), append
 * the shared trail row, and raise `po_line.received_qty`. The caller has already opened the
 * transaction, so a rejection returned from here rolls the whole thing back (invariant f).
 *
 * The idempotency key handed to J02 is derived from the LINE id, not from the caller's key, so even a
 * caller that reuses one key across two different receipts cannot make two lines collide, and a
 * replayed movement resolves to the same row (§H-IDEMPOTENT at the ledger layer as well as here).
 */
function recogniseLines(
  ctx: WorkspaceContext,
  doc: DocRow,
  lines: LineRow[],
  label: string,
  // D299 rule 1b: the person's override ask for a receipt into a refusing site (not kept, purchase block refuse).
  ask: { overrideBlock?: boolean | null | undefined; overrideReason?: string | null | undefined } = {},
): { failure: Result } | { overQty: number } {
  if (lines.length === 0) return { overQty: 0 };
  const cfg = readReceiptConfig(ctx);
  const trailLocation = doc.default_location_id ?? lines[0]?.location_id ?? null;
  if (trailLocation === null) return { failure: err('location_required', { grId: doc.id }) };
  const trailFor = trailHeaders(ctx, doc, trailLocation, label);
  // The first header opens before any movement, as it always did (the id order of a single-order receipt).
  trailFor(lines[0]?.po_id ?? doc.po_id);
  const now = ctx.clock.now();
  // D236 (ek-use-snapshot-vat): the order version in force at recognition, frozen on every line below with the
  // line's VAT code, so a later amendment never re-codes a delivery that came before it. Per order (ek-gr-multi-po).
  const versions = new Map<string, number | null>();
  const versionOf = (poId: string): number | null => {
    if (!versions.has(poId)) versions.set(poId, readActiveVersion(ctx, poId)?.version_number ?? null);
    return versions.get(poId) ?? null;
  };
  let overTotal = 0;
  const fail = (r: Result): { failure: Result } => ({ failure: r });

  for (const line of lines) {
    // The LIVE open quantity, re-read inside the transaction: a concurrent receipt against the same
    // PO line is serialised here, and the second caller is refused rather than silently clamped (c).
    const poLine = ctx.store.db
      .prepare('SELECT * FROM po_line WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, line.po_line_id) as PoLineRow | undefined;
    if (poLine === undefined) return fail(err('invalid_reference', { poLineId: line.po_line_id }));
    const { open, ceiling } = receiveCeiling(poLine.qty, poLine.received_qty, cfg);
    // NO SILENT CLAMP, in either direction. Above the configured ceiling the whole receipt is
    // REFUSED and rolls back; below it an over-delivery is accepted at its FULL quantity and the
    // excess is recorded as an exception. What never happens is the quantity quietly becoming
    // something other than what arrived.
    const refusal = overQuantityRefusal(line.qty, ceiling, cfg);
    if (refusal !== undefined) {
      return fail(
        err(refusal, {
          grId: doc.id,
          lineId: line.id,
          poLineId: poLine.id,
          open,
          ceiling,
          requested: line.qty,
        }),
      );
    }
    const overQty = Math.max(line.qty - open, 0);
    overTotal += overQty;
    const value = valueOnReceipt(line, poLine, poLine.received_qty);

    const item = readItemStock(ctx, line.item_id);
    let movementId: string | null = null;
    // D236 W3PO hook (ek-drop-deliver): a drop-ship line moves NO stock; the sales line is delivered instead.
    const drop = dropshipLineOf(ctx, poLine.id);
    if (drop.dropship) {
      const delivered = deliverDropship(ctx, poLine.id, line.qty, doc.received_at);
      if (!delivered.ok) return fail(delivered);
    } else if (item !== undefined && item.track_stock === 1) {
      if (line.location_id === null) return fail(err('location_required', { lineId: line.id }));
      // D236 W3PO hook (ek-line-unit): an order in a purchase unit books qty x factor stock units.
      const stock = stockQtyOf(ctx, poLine.id, line.qty, line.unit_cost_rappen);
      const moved = inventoryMove(ctx, {
        itemId: item.id,
        locationId: line.location_id,
        qty: stock.qty,
        movementType: 'receipt',
        unitCostMinor: stock.unitCostRappen,
        // ek-ch-unit-precision: the line's exact CHF value, so J03 values the stock at it and not at qty x a
        // whole-Rappen unit cost (10'000 at CHF 0.1235 is 123'500, not 120'000; a purchase factor rounds the same way).
        totalCostMinor: value,
        // (d): the document's own date, never "now" and never a caller-supplied one.
        effectiveDate: doc.received_at,
        lotId: line.lot_id,
        serialId: line.serial_id,
        sourceDocumentType: RECEIPT_SOURCE_DOCUMENT_TYPE,
        sourceDocumentId: doc.id,
        description: `${doc.number} ${line.description ?? ''}`.trim(),
        idempotencyKey: `gr:${line.id}:receipt`,
        overrideBlock: ask.overrideBlock ?? null,
        overrideReason: ask.overrideReason ?? null,
      },
      // The post refuses a day that does not exist itself; a line released later joins its receipt on the day it carries.
      { storedDay: true });
      if (!moved.ok) return fail(moved);
      movementId = ((moved as unknown as { movement: { id: string } }).movement.id ?? null) as string | null;
    }

    const trailLineId = appendTrailLine(ctx, trailFor(poLine.po_id), poLine.id, line.qty, movementId);
    ctx.store.db
      .prepare('UPDATE po_line SET received_qty = received_qty + ? WHERE workspace_id = ? AND id = ?')
      .run(line.qty, ctx.workspaceId, poLine.id);
    // US-J01.22: now the order line and the sales line both say what came, so the lots named for the customer can follow.
    if (drop.dropship && drop.soLineId !== null) directDeliveryChanged(ctx, poLine.po_id, [drop.soLineId]);
    ctx.store.db
      .prepare(
        `UPDATE goods_receipt_doc_line
            SET movement_id = ?, trail_line_id = ?, recognised_at = ?, over_receipt_qty = ?,
                tax_code = ?, po_version_no = ?, value_rappen = CASE WHEN value_rappen IS NULL THEN NULL ELSE ? END,
                inspection_status = CASE WHEN inspection_status = 'pending' THEN 'accepted' ELSE inspection_status END
          WHERE workspace_id = ? AND id = ?`,
      )
      .run(movementId, trailLineId, now, overQty, poLine.tax_code, versionOf(poLine.po_id), value, ctx.workspaceId, line.id);

    // The exception is a STORED, QUERYABLE fact, not a warning that scrolls past: the quantity on
    // the line, the flag on the header (which `goods_receipt_list` filters on and the Studio badges),
    // and an append-only event naming who accepted how many extra units against what was open.
    if (overQty > 0) {
      ctx.store.db
        .prepare('UPDATE goods_receipt_doc SET has_over_receipt = 1 WHERE workspace_id = ? AND id = ?')
        .run(ctx.workspaceId, doc.id);
      recordEvent(ctx, doc.id, line.id, 'over_receipt', `+${overQty} über offene Menge ${open} (bestellt ${poLine.qty})`);
    }
  }

  for (const poId of new Set(lines.map((l) => l.po_id))) syncPoStatus(ctx, poId);
  return { overQty: overTotal };
}

/**
 * D236 (ek-agent-events): the null-collapse ids the automation events key on. `postedGrId` and `reversedGrId`
 * name the receipt that moved; `overReceiptGrId` is set ONLY when this call recognised quantity above the open
 * order quantity; `receivedPoId` ONLY when it brought the order to fully received (`po.received` now fires from
 * I02 too, not from D02 alone).
 */
function withEventIds(
  ctx: WorkspaceContext,
  grId: string,
  statusBefore: ReadonlyMap<string, string>,
  over: number,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  // The first order (header order) this call brought to fully received; `po.received` keys one order per call.
  let receivedPoId: string | null = null;
  for (const [poId, before] of statusBefore) {
    if (before !== 'received' && readPo(ctx, poId)?.status === 'received') {
      receivedPoId = poId;
      break;
    }
  }
  return {
    ...detailOf(ctx, grId),
    ...extra,
    overReceiptGrId: over > 0 ? grId : null,
    receivedPoId,
  };
}

/**
 * D236 (ek-use-item-cost, agent SUPPLIER's seam): the item's purchase price follows the goods receipt when
 * `purchasing.update_item_cost = on_receipt` (a no-op under every other value, `off` by default). Called once per
 * order, with the order lines this call recognised, inside the same transaction as the recognition.
 */
function followReceiptItemCost(ctx: WorkspaceContext, lines: readonly LineRow[]): void {
  const byPo = new Map<string, string[]>();
  for (const l of lines) byPo.set(l.po_id, [...(byPo.get(l.po_id) ?? []), l.po_line_id]);
  for (const [poId, poLineIds] of byPo) followItemCost(ctx, 'receipt', { poId, poLineIds });
}

/** The status of each of the receipt's orders, read before a recognition (for `withEventIds`). */
function poStatuses(ctx: WorkspaceContext, doc: DocRow): Map<string, string> {
  return new Map(docPoIds(ctx, doc).map((poId) => [poId, readPo(ctx, poId)?.status ?? '']));
}

/**
 * Keep `purchase_order.status` in step with what the LINES actually say, in both directions.
 *
 *  - `sent -> received` once every line is fully received: the D02 `receipt_record` rule, unchanged.
 *  - `received -> sent` when a reversal has left a line short again (owner decision, 11.08.2026,
 *    the D02 transition table widened for exactly this). Without it the column claimed `received`
 *    while the lines said otherwise, and every reader of that column, including the 3-way match's
 *    own `sent|received` admission, was reading a stale claim.
 *
 * Both directions consult `isPoTransitionAllowed`, so D02's table stays the single §H-ENUM authority
 * and this function can never invent an edge the enum does not admit.
 */
function syncPoStatus(ctx: WorkspaceContext, poId: string): void {
  const po = readPo(ctx, poId);
  if (po === undefined) return;
  const lines = readPoLines(ctx, poId);
  if (lines.length === 0) return;
  const fullyReceived = lines.every((l) => l.received_qty >= l.qty);
  const target = po.status === 'sent' && fullyReceived ? 'received' : po.status === 'received' && !fullyReceived ? 'sent' : undefined;
  if (target === undefined) return;
  // K0 fix-po-edges: the table check and the guarded write live in one helper.
  tryMovePoStatus(ctx, { poId, from: po.status, to: target });
}

// --- goods_receipt_post ------------------------------------------------------------------------

export interface GoodsReceiptSimpleInput {
  grId?: string;
  idempotencyKey?: string;
}

export interface GoodsReceiptPostInput extends GoodsReceiptSimpleInput {
  /**
   * D236 (ek-gr-short): what a short delivery does with the order's open rest. `keep` (default): it stays open
   * for a later delivery. `close`: the order's rest is waived in the same transaction (`po_close_short`), with
   * the optional `reason` on the receipt's `rest_closed` event (D204).
   */
  rest?: string;
  reason?: string;
  /** D299 rule 1b: override a refusing site (not kept, purchase block refuse) for this receipt once, with a reason. */
  overrideBlock?: boolean | null;
  overrideReason?: string | null;
}

/**
 * Post the receipt (US-I02.3). ONE transaction: re-validate every line against the LIVE purchase
 * order, write the J02 movements, append the trail, raise `received_qty`, freeze the document.
 *
 * There is NO date parameter, deliberately (invariant d). The movements are stamped with the
 * document's stored `received_at` and the period guard is asserted against that same date, so a
 * sealed year cannot be back-charged by moving the posting date into an open one.
 */
export function goodsReceiptPost(ctx: WorkspaceContext, input: GoodsReceiptPostInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const keyErr = requireKey(input.idempotencyKey);
  if (keyErr !== undefined) return keyErr;
  const rest = input.rest ?? 'keep';
  if (rest !== 'keep' && rest !== 'close') return err('invalid_input', { field: 'rest', rest: input.rest });
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;

  const run = (): Result => {
    const doc = readDoc(ctx, input.grId);
    if (doc === undefined) return err('not_found', { grId: input.grId });
    // Row-level double-post guard, independent of the idempotency key (invariant a).
    if (doc.status !== 'draft') return err('invalid_transition', { grId: doc.id, status: doc.status });
    // A draft from before the check: nothing is booked on a day that does not exist. The draft is cancelled and opened anew.
    if (!isCalendarDate(doc.received_at)) return err('invalid_input', { field: 'receivedAt', grId: doc.id, reason: 'not_a_day' });

    const periodOpen = ctx.periods.assertOpen(doc.received_at);
    if (!periodOpen.ok) return periodOpen;

    const lines = readDocLines(ctx, doc.id);
    if (lines.length === 0) return err('invalid_input', { field: 'lines', grId: doc.id });

    // D353: an order held after this receipt was opened. A delivery already posted keeps its inspection steps.
    for (const poId of docPoIds(ctx, doc)) {
      const held = poHoldRefusal(ctx, readPo(ctx, poId), 'receive');
      if (held !== null) return held;
    }

    const statusBefore = poStatuses(ctx, doc);
    const recognise = lines.filter((l) => RECOGNISED_INSPECTION_STATUSES.includes(l.inspection_status));
    const recognised = recogniseLines(ctx, doc, recognise, 'Wareneingang', { overrideBlock: input.overrideBlock, overrideReason: input.overrideReason });
    if ('failure' in recognised) return recognised.failure;
    followReceiptItemCost(ctx, recognise);

    const now = ctx.clock.now();
    // K6: the post through the one status door (`draft -> posted`).
    moveStatus(ctx, { family: 'goods_receipt', id: doc.id, from: doc.status, to: 'posted', set: { posted_at: now, posted_by: ctx.actor, updated_at: now } });
    recordEvent(ctx, doc.id, null, 'posted', null);

    // D236 (ek-gr-short): close the rest in the SAME transaction, so "posted and the rest waived" is one act. A
    // held line keeps its quantity open on purpose (an inspection is pending), so a close with a held line is
    // refused rather than waiving quantity that may still be accepted. Nothing open means nothing to close.
    let restClosedPoId: string | null = null;
    if (rest === 'close') {
      if (lines.some((l) => l.inspection_status === 'pending')) return err('rest_has_held_lines', { grId: doc.id });
      // Every order of the receipt that still has quantity open (one, unless ek-gr-multi-po is on).
      for (const poId of docPoIds(ctx, doc)) {
        const stillOpen = readPoLines(ctx, poId).some((l) => l.qty - l.received_qty > 0);
        if (!stillOpen) continue;
        const closed = ctx.store.innerWrite('goods_receipt_post', () =>
          poCloseShort(ctx, { poId, idempotencyKey: `${input.idempotencyKey as string}#rest#${poId}` }),
        );
        if (!closed.ok) return closed;
        restClosedPoId ??= poId;
      }
      if (restClosedPoId !== null) {
        ctx.store.db.prepare('UPDATE goods_receipt_doc SET rest_closed = 1 WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, doc.id);
        recordEvent(ctx, doc.id, null, 'rest_closed', reason);
      }
    }
    return ok(withEventIds(ctx, doc.id, statusBefore, recognised.overQty, { postedGrId: doc.id, restClosedPoId }));
  };

  return runTx(ctx, 'goods_receipt_post', input.idempotencyKey, run);
}

// --- goods_receipt_accept_lines / reject_lines -------------------------------------------------

export interface GoodsReceiptLineDecisionInput {
  grId?: string;
  lineIds?: string[];
  reason?: string;
  idempotencyKey?: string;
  /** D299 rule 1b (accept only): override a refusing site for the accepted lines once, with a reason. */
  overrideBlock?: boolean | null;
  overrideReason?: string | null;
}

type Selection = { ok: true; lines: LineRow[] } | { ok: false; rejection: Result };

/** Resolve the named lines, refusing any that is not currently HELD (`pending`). */
function decisionLines(ctx: WorkspaceContext, doc: DocRow, lineIds: unknown): Selection {
  if (!Array.isArray(lineIds) || lineIds.length === 0) {
    return { ok: false, rejection: err('invalid_input', { field: 'lineIds' }) };
  }
  const byId = new Map(readDocLines(ctx, doc.id).map((l) => [l.id, l]));
  const out: LineRow[] = [];
  for (const id of lineIds) {
    const line = typeof id === 'string' ? byId.get(id) : undefined;
    if (line === undefined) return { ok: false, rejection: err('not_found', { lineId: id }) };
    if (line.inspection_status !== 'pending') {
      return {
        ok: false,
        rejection: err('invalid_transition', { lineId: line.id, inspectionStatus: line.inspection_status }),
      };
    }
    out.push(line);
  }
  return { ok: true, lines: out };
}

/**
 * Release held lines into stock (US-I02.5): exactly what post would have done for them, at the
 * document's own date and under the same live open-quantity and period guards.
 */
export function goodsReceiptAcceptLines(ctx: WorkspaceContext, input: GoodsReceiptLineDecisionInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const keyErr = requireKey(input.idempotencyKey);
  if (keyErr !== undefined) return keyErr;

  const run = (): Result => {
    const doc = readDoc(ctx, input.grId);
    if (doc === undefined) return err('not_found', { grId: input.grId });
    if (doc.status !== 'posted') return err('invalid_transition', { grId: doc.id, status: doc.status });

    const periodOpen = ctx.periods.assertOpen(doc.received_at);
    if (!periodOpen.ok) return periodOpen;

    const selected = decisionLines(ctx, doc, input.lineIds);
    if (!selected.ok) return selected.rejection;

    const statusBefore = poStatuses(ctx, doc);
    const recognised = recogniseLines(ctx, doc, selected.lines, 'Wareneingang Freigabe', { overrideBlock: input.overrideBlock, overrideReason: input.overrideReason });
    if ('failure' in recognised) return recognised.failure;
    followReceiptItemCost(ctx, selected.lines);
    for (const line of selected.lines) recordEvent(ctx, doc.id, line.id, 'accepted', input.reason ?? null);
    touchDoc(ctx, doc.id);
    return ok(withEventIds(ctx, doc.id, statusBefore, recognised.overQty, {}));
  };

  return runTx(ctx, 'goods_receipt_accept_lines', input.idempotencyKey, run);
}

/**
 * Refuse held lines (US-I02.5). No movement and no PO quantity: a rejected quantity never entered
 * stock, so the ordered quantity simply stays open and can be received again on a later delivery.
 * The decision is an append-only event with the actor and time on it (D204: the reason when given).
 */
export function goodsReceiptRejectLines(ctx: WorkspaceContext, input: GoodsReceiptLineDecisionInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const keyErr = requireKey(input.idempotencyKey);
  if (keyErr !== undefined) return keyErr;
  // D204: no reason is required; the append-only event keeps who and when, and a given reason.
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;

  const run = (): Result => {
    const doc = readDoc(ctx, input.grId);
    if (doc === undefined) return err('not_found', { grId: input.grId });
    if (doc.status !== 'posted') return err('invalid_transition', { grId: doc.id, status: doc.status });

    const selected = decisionLines(ctx, doc, input.lineIds);
    if (!selected.ok) return selected.rejection;

    const now = ctx.clock.now();
    for (const line of selected.lines) {
      ctx.store.db
        .prepare(
          "UPDATE goods_receipt_doc_line SET inspection_status = 'rejected', rejected_at = ?, reject_reason = ? WHERE workspace_id = ? AND id = ?",
        )
        .run(now, reason, ctx.workspaceId, line.id);
      recordEvent(ctx, doc.id, line.id, 'rejected', reason);
    }
    touchDoc(ctx, doc.id);
    return ok(detailOf(ctx, doc.id));
  };

  return runTx(ctx, 'goods_receipt_reject_lines', input.idempotencyKey, run);
}

// --- goods_receipt_reverse ---------------------------------------------------------------------

export interface GoodsReceiptReverseInput {
  grId?: string;
  reason?: string;
  idempotencyKey?: string;
}

/**
 * Reverse a posted receipt (US-I02.4). The correction for a posted mistake, and the ONLY one:
 * nothing about the original document, its movements or its trail rows is edited or deleted
 * (invariant b). What is written is the compensation:
 *
 *  - a J02 `return` movement of equal magnitude and OPPOSITE sign per recognised line, at the
 *    document's own date, carrying the same source-document link so the pair is findable together,
 *  - a NEGATIVE trail row per line, so `SUM(trail.qty) == po_line.received_qty` still holds,
 *  - the `received_qty` rollback, which can never drive the counter below zero because it subtracts
 *    exactly what this document added,
 *  - the original marked `reversed`, with who and when.
 *
 * A line I04 has already billed refuses with `line_already_billed`: unwinding received quantity that
 * a vendor bill has already been matched against would break the three-way match rather than correct
 * it. If stock has since left the warehouse, J02's own `insufficient_stock` guard refuses the
 * reversal and the whole transaction rolls back, which is the honest answer: the goods are gone, so
 * the correction is a stocktake adjustment (J05), not an un-receipt.
 */
export function goodsReceiptReverse(ctx: WorkspaceContext, input: GoodsReceiptReverseInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const mayNotCancel = cancelRefused(ctx);
  if (mayNotCancel !== null) return mayNotCancel;
  const keyErr = requireKey(input.idempotencyKey);
  if (keyErr !== undefined) return keyErr;
  // D204: no reason is required; the append-only event keeps who and when, and a given reason.
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;

  const run = (): Result => {
    const doc = readDoc(ctx, input.grId);
    if (doc === undefined) return err('not_found', { grId: input.grId });
    if (doc.status !== 'posted') return err('invalid_transition', { grId: doc.id, status: doc.status });

    // (d) against the period the receipt BELONGS to: a sealed period's stock history is not
    // un-receivable, and there is no reversal date to move it into an open one.
    const periodOpen = ctx.periods.assertOpen(doc.received_at);
    if (!periodOpen.ok) return periodOpen;

    const lines = readDocLines(ctx, doc.id);
    const recognised = lines.filter((l) => l.recognised_at !== null && l.reversal_trail_line_id === null);
    for (const line of recognised) {
      if (line.billed_qty > 0) return err('line_already_billed', { grId: doc.id, lineId: line.id, billedQty: line.billed_qty });
    }
    // A55 hook (supplier returns): goods out on a standing return would leave stock and the order a second time.
    if (receiptHasStandingReturns(ctx, doc.id)) return err('receipt_has_returns', { grId: doc.id });
    // D236 LC hook (ek-use-reverse-lc): the receipt's landed cost goes back with it, by reversing entry, while the stock still carries it.
    { const lc = reverseLandedCostsOfReceipt(ctx, doc.id, reason); if (!lc.ok) return lc; }

    const trailLocation = doc.default_location_id ?? recognised[0]?.location_id ?? null;
    // One compensating trail header per order (ek-gr-multi-po); a single-order receipt opens exactly one.
    const trailFor = trailLocation === null ? null : trailHeaders(ctx, doc, trailLocation, 'Wareneingang Storno');
    if (trailFor !== null && recognised.length > 0) trailFor(recognised[0]?.po_id ?? doc.po_id);
    const now = ctx.clock.now();

    for (const line of recognised) {
      let reversalMovementId: string | null = null;
      // D236 W3PO hook (ek-drop-deliver): a drop-ship receipt's reversal takes the sales line's delivery back.
      if (line.movement_id === null && dropshipLineOf(ctx, line.po_line_id).dropship) {
        const back = deliverDropship(ctx, line.po_line_id, -line.qty, doc.received_at);
        if (!back.ok) return back;
      }
      if (line.movement_id !== null && line.location_id !== null && line.item_id !== null) {
        // D236 W3PO hook (ek-line-unit): the compensation is the same stock quantity the receipt booked.
        const stock = stockQtyOf(ctx, line.po_line_id, line.qty, line.unit_cost_rappen);
        const moved = inventoryMove(ctx, {
          itemId: line.item_id,
          locationId: line.location_id,
          qty: -stock.qty,
          // J02 has no `receipt_reversal` type; `return` is the type that carries the caller's sign
          // and whose documented negative case is exactly this (a return to the vendor).
          movementType: 'return',
          unitCostMinor: stock.unitCostRappen,
          effectiveDate: doc.received_at,
          lotId: line.lot_id,
          serialId: line.serial_id,
          sourceDocumentType: RECEIPT_SOURCE_DOCUMENT_TYPE,
          sourceDocumentId: doc.id,
          description: `Storno ${doc.number}`,
          idempotencyKey: `gr:${line.id}:reversal`,
        }, { storedDay: true });
        if (!moved.ok) return moved;
        reversalMovementId = ((moved as unknown as { movement: { id: string } }).movement.id ?? null) as string | null;
      }

      const reversalTrailLineId =
        trailFor === null ? null : appendTrailLine(ctx, trailFor(line.po_id), line.po_line_id, -line.qty, reversalMovementId);
      ctx.store.db
        .prepare(
          'UPDATE po_line SET received_qty = MAX(received_qty - ?, 0) WHERE workspace_id = ? AND id = ?',
        )
        .run(line.qty, ctx.workspaceId, line.po_line_id);
      const drop = dropshipLineOf(ctx, line.po_line_id);
      if (drop.dropship && drop.soLineId !== null) directDeliveryChanged(ctx, line.po_id, [drop.soLineId]);
      ctx.store.db
        .prepare(
          'UPDATE goods_receipt_doc_line SET reversal_movement_id = ?, reversal_trail_line_id = ? WHERE workspace_id = ? AND id = ?',
        )
        .run(reversalMovementId, reversalTrailLineId, ctx.workspaceId, line.id);
    }

    // The rollback may have left a fully received order short again, so the ORDER's status has to
    // walk back with it (the `received -> sent` edge, owner decision 11.08.2026). Nothing else in
    // the product may be left claiming a quantity the lines no longer carry.
    for (const poId of docPoIds(ctx, doc)) syncPoStatus(ctx, poId);

    // K6: the reversal through the one status door (`posted -> reversed`).
    moveStatus(ctx, { family: 'goods_receipt', id: doc.id, from: doc.status, to: 'reversed', set: { reversed_at: now, reversed_by: ctx.actor, updated_at: now } });
    recordEvent(ctx, doc.id, null, 'reversed', reason);
    // D236 (ek-agent-events): `goods_receipt.reversed` keys on `reversedGrId`.
    return ok({ ...detailOf(ctx, doc.id), reversedGrId: doc.id });
  };

  return runTx(ctx, 'goods_receipt_reverse', input.idempotencyKey, run);
}

// --- goods_receipt_cancel ----------------------------------------------------------------------

export interface GoodsReceiptCancelInput {
  grId?: string;
  reason?: string | null;
  idempotencyKey?: string;
}

/** Abandon a DRAFT (nothing physical has happened yet). A posted receipt is reversed, never cancelled. */
export function goodsReceiptCancel(ctx: WorkspaceContext, input: GoodsReceiptCancelInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const keyErr = requireKey(input.idempotencyKey);
  if (keyErr !== undefined) return keyErr;

  const run = (): Result => {
    const doc = readDoc(ctx, input.grId);
    if (doc === undefined) return err('not_found', { grId: input.grId });
    if (doc.status !== 'draft') return err('invalid_transition', { grId: doc.id, status: doc.status });
    const now = ctx.clock.now();
    // K6: the cancel through the one status door (`draft -> cancelled`).
    moveStatus(ctx, { family: 'goods_receipt', id: doc.id, from: doc.status, to: 'cancelled', set: { cancelled_at: now, cancel_reason: input.reason ?? null, updated_at: now } });
    recordEvent(ctx, doc.id, null, 'cancelled', input.reason ?? null);
    return ok(detailOf(ctx, doc.id));
  };

  return runTx(ctx, 'goods_receipt_cancel', input.idempotencyKey, run);
}

// --- reads --------------------------------------------------------------------------------------

export function goodsReceiptGet(ctx: WorkspaceContext, input: { grId?: string }): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;
  const doc = readDoc(ctx, input.grId);
  if (doc === undefined) return err('not_found', { grId: input.grId });
  return ok(detailOf(ctx, doc.id));
}

export interface GoodsReceiptListInput {
  status?: string | string[];
  poId?: string;
  supplierContactId?: string;
  fromDate?: string;
  toDate?: string;
  q?: string;
  /** The exception cut: only receipts that took more than the order had open. */
  hasOverReceipt?: boolean;
  savedViewId?: string;
}

export function goodsReceiptList(ctx: WorkspaceContext, input: GoodsReceiptListInput = {}): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;

  // A `goods_receipt` saved view (G00) merges its stored filters UNDERNEATH any filter named
  // explicitly here (the requisition / poList precedent).
  const viewed = applySavedView(ctx, 'goods_receipt', {
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.poId !== undefined ? { poId: input.poId } : {}),
    ...(input.supplierContactId !== undefined ? { supplierContactId: input.supplierContactId } : {}),
    ...(input.fromDate !== undefined ? { fromDate: input.fromDate } : {}),
    ...(input.toDate !== undefined ? { toDate: input.toDate } : {}),
    ...(input.q !== undefined ? { q: input.q } : {}),
    ...(input.hasOverReceipt !== undefined ? { hasOverReceipt: input.hasOverReceipt } : {}),
    ...(input.savedViewId !== undefined ? { savedViewId: input.savedViewId } : {}),
  });
  if (!viewed.ok) return viewed;
  const f = viewed.filter as GoodsReceiptListInput;

  const clauses = ['d.workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  const statuses = Array.isArray(f.status)
    ? f.status
    : typeof f.status === 'string' && f.status.length > 0
      ? [f.status]
      : [];
  const valid = statuses.filter((s) => (GOODS_RECEIPT_STATUSES as readonly string[]).includes(s));
  if (valid.length > 0) {
    clauses.push(`d.status IN (${valid.map(() => '?').join(', ')})`);
    params.push(...valid);
  }
  if (typeof f.poId === 'string' && f.poId.length > 0) {
    // D236 (ek-gr-multi-po): a receipt that also carries this order is listed under it too.
    clauses.push('(d.po_id = ? OR EXISTS (SELECT 1 FROM goods_receipt_doc_po x WHERE x.workspace_id = d.workspace_id AND x.gr_id = d.id AND x.po_id = ?))');
    params.push(f.poId, f.poId);
  }
  if (typeof f.supplierContactId === 'string' && f.supplierContactId.length > 0) {
    // K1 r3 (code critic r2 finding 7): a posted receipt keeps naming a merged-away supplier, so the filter
    // reads over the merge identity of the survivor, whichever id was asked for.
    const identity = mergeIdentityRows(ctx, resolveContactRef(ctx, f.supplierContactId)?.id ?? f.supplierContactId);
    clauses.push(`d.supplier_contact_id IN (${identity.map(() => '?').join(', ')})`);
    params.push(...identity);
  }
  if (typeof f.fromDate === 'string' && f.fromDate.length > 0) {
    clauses.push('d.received_at >= ?');
    params.push(f.fromDate.slice(0, 10));
  }
  if (typeof f.toDate === 'string' && f.toDate.length > 0) {
    clauses.push('d.received_at <= ?');
    params.push(f.toDate.slice(0, 10));
  }
  // The exception cut a buyer actually asks for: "which deliveries came in over what we ordered?"
  if (f.hasOverReceipt === true) clauses.push('d.has_over_receipt = 1');
  else if (f.hasOverReceipt === false) clauses.push('d.has_over_receipt = 0');
  if (typeof f.q === 'string' && f.q.trim().length > 0) {
    // D236 (ek-gr-dn-ref): the supplier's delivery-note number is searchable too.
    clauses.push(
      `(lower(d.number) LIKE ? OR lower(COALESCE(d.note, '')) LIKE ? OR lower(COALESCE(d.supplier_delivery_note, '')) LIKE ?)`,
    );
    const like = `%${f.q.trim().toLowerCase()}%`;
    params.push(like, like, like);
  }

  // D236 (ek-gr-total): the value is that of what the receipt RECOGNISES (inspection none or accepted), the same
  // rule as the preview's `valueRappen`; a held or rejected line is not value the warehouse took.
  // D236 (ek-gr-billed): the billed and billable quantities of the recognised, not reversed lines, from the
  // `billed_qty` the three-way match (I04) raises on each receipt line.
  const rows = ctx.store.db
    .prepare(
      `SELECT d.*, po.number AS po_number, c.name AS supplier_name,
              (SELECT COUNT(*) FROM goods_receipt_doc_line gl
                WHERE gl.workspace_id = d.workspace_id AND gl.gr_id = d.id) AS line_count,
              (SELECT COALESCE(SUM(COALESCE(gl.value_rappen, gl.qty * gl.unit_cost_rappen)), 0) FROM goods_receipt_doc_line gl
                WHERE gl.workspace_id = d.workspace_id AND gl.gr_id = d.id
                  AND gl.inspection_status IN ('none', 'accepted')) AS value_rappen,
              (SELECT COALESCE(SUM(gl.over_receipt_qty), 0) FROM goods_receipt_doc_line gl
                WHERE gl.workspace_id = d.workspace_id AND gl.gr_id = d.id) AS over_receipt_qty,
              (SELECT COALESCE(SUM(gl.qty), 0) FROM goods_receipt_doc_line gl
                WHERE gl.workspace_id = d.workspace_id AND gl.gr_id = d.id
                  AND gl.recognised_at IS NOT NULL AND gl.reversal_trail_line_id IS NULL) AS billable_qty,
              (SELECT COALESCE(SUM(MIN(gl.billed_qty, gl.qty)), 0) FROM goods_receipt_doc_line gl
                WHERE gl.workspace_id = d.workspace_id AND gl.gr_id = d.id
                  AND gl.recognised_at IS NOT NULL AND gl.reversal_trail_line_id IS NULL) AS billed_qty
         FROM goods_receipt_doc d
         JOIN purchase_order po ON po.id = d.po_id AND po.workspace_id = d.workspace_id
         JOIN contact c ON c.id = d.supplier_contact_id AND c.workspace_id = d.workspace_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY d.received_at DESC, d.number DESC`,
    )
    .all(...params) as (DocRow & {
    po_number: string;
    supplier_name: string;
    line_count: number;
    value_rappen: number;
    over_receipt_qty: number;
    billable_qty: number;
    billed_qty: number;
  })[];

  return ok({
    goodsReceipts: rows.map((r) => ({
      ...mapDoc(r),
      poNumber: r.po_number,
      supplierName: r.supplier_name,
      lineCount: r.line_count,
      valueRappen: r.value_rappen,
      overReceiptQty: r.over_receipt_qty,
      billedQty: r.billed_qty,
      billingStatus: billingStatusOf(r.billable_qty, r.billed_qty),
    })),
  });
}

/**
 * D236 (ek-gr-billed): `none` when nothing on the receipt counts (a draft, a reversed or fully held receipt),
 * else `unbilled`, `partial` or `billed` by how much of the recognised quantity a supplier bill has consumed.
 */
export function billingStatusOf(billable: number, billed: number): ReceiptBillingStatus {
  if (billable <= 0) return 'none';
  if (billed <= 0) return 'unbilled';
  return billed >= billable ? 'billed' : 'partial';
}

/**
 * D211: how many goods receipts `goodsReceiptList({ status: statuses })` lists, as one COUNT over the
 * same tables, joins (a receipt whose PO or supplier row is gone is not listed, so it is not counted),
 * status clause and tenant fence.
 */
export function countGoodsReceipts(ctx: WorkspaceContext, statuses: readonly string[]): number {
  if (statuses.length === 0) return 0;
  const row = ctx.store.db
    .prepare(
      `SELECT COUNT(*) AS n
         FROM goods_receipt_doc d
         JOIN purchase_order po ON po.id = d.po_id AND po.workspace_id = d.workspace_id
         JOIN contact c ON c.id = d.supplier_contact_id AND c.workspace_id = d.workspace_id
        WHERE d.workspace_id = ? AND d.status IN (${statuses.map(() => '?').join(', ')})`,
    )
    .get(ctx.workspaceId, ...statuses) as { n: number };
  return row.n;
}

/**
 * I04's consumer read: the receipt lines a three-way match may bill. Only RECOGNISED lines (a
 * movement exists, or a non-stock line whose quantity was advanced), never a reversed one, and never
 * a line already fully billed. Returns the stable `goods_receipt_doc_line.id` I03 targets for landed
 * cost and I04 marks billed.
 */
export function goodsReceiptLinesForMatch(ctx: WorkspaceContext, input: { poLineIds?: string[] }): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;
  const ids = Array.isArray(input.poLineIds) ? input.poLineIds.filter((i) => typeof i === 'string' && i.length > 0) : [];
  if (ids.length === 0) return err('invalid_input', { field: 'poLineIds' });

  const rows = ctx.store.db
    .prepare(
      `SELECT l.*, d.number AS gr_number, d.received_at AS received_at, d.status AS doc_status
         FROM goods_receipt_doc_line l
         JOIN goods_receipt_doc d ON d.id = l.gr_id AND d.workspace_id = l.workspace_id
        WHERE l.workspace_id = ? AND d.status = 'posted'
          AND l.recognised_at IS NOT NULL AND l.reversal_trail_line_id IS NULL
          AND l.billed_qty < l.qty
          AND l.po_line_id IN (${ids.map(() => '?').join(', ')})
        ORDER BY d.received_at, d.number, l.line_no`,
    )
    .all(ctx.workspaceId, ...ids) as (LineRow & { gr_number: string; received_at: string; doc_status: string })[];

  return ok({
    lines: rows.map((r) => ({
      ...mapLine(ctx, r),
      grNumber: r.gr_number,
      receivedAt: r.received_at,
      openQty: r.qty - r.billed_qty,
    })),
  });
}

export function goodsReceiptGetConfig(ctx: WorkspaceContext): Result {
  const capable = ctx.capabilities.assert(READ_CAP);
  if (!capable.ok) return capable;
  const cfg = readReceiptConfig(ctx);
  return ok({ allowOverReceipt: cfg.allowOverReceipt, overReceiptPct: cfg.overReceiptPct, overReceiptMode: cfg.mode });
}

export interface GoodsReceiptSetConfigInput {
  allowOverReceipt?: boolean;
  overReceiptPct?: number;
  idempotencyKey?: string;
}

/**
 * Set the workspace over-receipt posture. Plain policy: posts no journal entry, moves no stock, and
 * never rewrites history, so flipping it changes only what a FUTURE post will accept. A receipt
 * already taken stays exactly as it was recorded.
 */
export function goodsReceiptSetConfig(ctx: WorkspaceContext, input: GoodsReceiptSetConfigInput): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const keyErr = requireKey(input.idempotencyKey);
  if (keyErr !== undefined) return keyErr;
  if (typeof input.allowOverReceipt !== 'boolean') return err('invalid_input', { field: 'allowOverReceipt' });
  // OMITTING the percentage means NO CAP, which is how a cap is cleared as well as how it is never
  // set. There is deliberately no null on the wire: an absent field is unambiguous on both faces.
  const pct = input.overReceiptPct === undefined ? null : input.overReceiptPct;
  if (pct !== null && (!Number.isInteger(pct) || pct <= 0 || pct > 100)) {
    return err('invalid_input', { field: 'overReceiptPct' });
  }

  // D236 (ek-gr-over): a FACADE over the registry. The two keys `goods_receipts.over_receipt` and
  // `.over_receipt_pct` are the one truth (the settings screen's control); this verb writes them through
  // `settings_set`, so the owning capability (`post`), the human-only rule and the history apply as on the
  // screen. It no longer writes `goods_receipt_config`.
  const mode: OverReceiptMode = input.allowOverReceipt !== true ? 'refuse' : pct === null ? 'accept_flag' : 'cap';
  const key = input.idempotencyKey as string;
  // G24 K1 (K1C-5): ONE verb call is ONE change set of the configuration ledger, so a revert takes the whole act
  // back; and a refusal of the second write rolls the first back with it (configWriteTx).
  return runTx(ctx, 'goods_receipt_set_config', key, () =>
    configWriteTx(ctx, () => inOneChangeSet(ctx, () => setReceiptConfigInTx(ctx, key, mode, pct))),
  );
}

function setReceiptConfigInTx(ctx: WorkspaceContext, key: string, mode: OverReceiptMode, pct: number | null): Result {
  // The legacy row of this workspace is superseded by the choice made now (it would shadow a choice of the
  // default, which `settings_set` stores no row for).
  ctx.store.db.prepare('DELETE FROM goods_receipt_config WHERE workspace_id = ?').run(ctx.workspaceId);
  const setMode = ctx.store.innerWrite('goods_receipt_set_config', () =>
    settingsSet(ctx, { key: OVER_RECEIPT_KEY, value: mode, idempotencyKey: `${key}#mode` }),
  );
  if (!setMode.ok) return setMode;
  if (pct !== null) {
    const setPct = ctx.store.innerWrite('goods_receipt_set_config', () =>
      settingsSet(ctx, { key: OVER_RECEIPT_PCT_KEY, value: pct, idempotencyKey: `${key}#pct` }),
    );
    if (!setPct.ok) return setPct;
  }
  const cfg = readReceiptConfig(ctx);
  return ok({ allowOverReceipt: cfg.allowOverReceipt, overReceiptPct: cfg.overReceiptPct, overReceiptMode: cfg.mode });
}

// --- A55 seam (supplier returns, D236 ek-ret-doc / ek-ret-replace) ------------------------------------------------
//
// The ONE place outside this file's own verbs that moves `po_line.received_qty`, kept HERE so I02 stays the writer of
// the received quantity and of the shared trail. A sent supplier return gives its quantity back to the order (the
// `reopen` posture) by a NEGATIVE trail row and the matching `received_qty` decrement; its reversal takes it again by
// a POSITIVE row. Either way `SUM(goods_receipt_line.qty for a po_line) == po_line.received_qty` keeps holding, and
// the order's status follows its lines through `syncPoStatus` (the `received -> sent` edge and back). The trail
// header reuses the location of the receipt line's own recognition header, so it never needs a location of its own.
// The caller (`supplierReturn.ts`) runs inside its own transaction; nothing here commits.

export interface SupplierReturnReceivedInput {
  /** The I02 receipt line the return names. */
  grLineId: string;
  /** Signed: negative gives quantity back to the order (send), positive takes it again (reversal). */
  qty: number;
  /** The J02 movement of the same act, or null for a non-stock line. */
  movementId: string | null;
  /** The trail header note, e.g. `Rücksendung RS-2026-0001`. */
  label: string;
  /** The date the trail header is stamped with (the return date). */
  at: string;
}

export function supplierReturnAdjustReceived(ctx: WorkspaceContext, input: SupplierReturnReceivedInput): Result {
  const line = ctx.store.db
    .prepare('SELECT * FROM goods_receipt_doc_line WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.grLineId) as LineRow | undefined;
  if (line === undefined || line.trail_line_id === null) return err('invalid_reference', { grLineId: input.grLineId });
  const header = ctx.store.db
    .prepare(
      `SELECT h.location_id AS location_id FROM goods_receipt_line t
         JOIN goods_receipt h ON h.id = t.receipt_id AND h.workspace_id = t.workspace_id
        WHERE t.workspace_id = ? AND t.id = ?`,
    )
    .get(ctx.workspaceId, line.trail_line_id) as { location_id: string } | undefined;
  if (header === undefined) return err('invalid_reference', { grLineId: input.grLineId });
  if (!Number.isInteger(input.qty) || input.qty === 0) return err('invalid_input', { field: 'qty' });
  const trailId = ctx.ids.next('rcpt');
  ctx.store.db
    .prepare(
      `INSERT INTO goods_receipt (id, workspace_id, po_id, location_id, received_at, note, idempotency_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(trailId, ctx.workspaceId, line.po_id, header.location_id, input.at, input.label, null, ctx.clock.now());
  const trailLineId = appendTrailLine(ctx, trailId, line.po_line_id, input.qty, input.movementId);
  ctx.store.db
    .prepare('UPDATE po_line SET received_qty = received_qty + ? WHERE workspace_id = ? AND id = ?')
    .run(input.qty, ctx.workspaceId, line.po_line_id);
  // US-J01.22: the supplier owes the customer more, or less again, also while the order keeps its status.
  const drop = dropshipLineOf(ctx, line.po_line_id);
  if (drop.dropship && drop.soLineId !== null) directDeliveryChanged(ctx, line.po_id, [drop.soLineId]);
  syncPoStatus(ctx, line.po_id);
  return ok({ trailLineId });
}

/**
 * A55: whether a posted receipt has goods out on a supplier return that still stands (sent, credited or closed, never
 * reversed). `goods_receipt_reverse` refuses such a receipt (`receipt_has_returns`): its compensation would take the
 * returned goods out of stock and off the order a second time. The return is reversed first.
 */
export function receiptHasStandingReturns(ctx: WorkspaceContext, grId: string): boolean {
  return (
    ctx.store.db
      .prepare(
        "SELECT 1 FROM supplier_return WHERE workspace_id = ? AND gr_id = ? AND kind = 'goods' AND status IN ('sent', 'credited', 'closed') LIMIT 1",
      )
      .get(ctx.workspaceId, grId) !== undefined
  );
}
