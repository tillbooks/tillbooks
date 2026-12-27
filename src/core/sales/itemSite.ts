/**
 * D00 slice G3 (US-D00.41, .44, .45, .46; D289): the item per warehouse, and the one answer to "does this item move
 * stock here". MONEY PATH: it decides what may post at a warehouse and what a line may carry; the posting itself is
 * unchanged.
 *
 * WHICH ENGINE CALLS WHAT (the "two engines on one table" trap, `stock_movement`): neither engine copies a site
 * rule. The site rule of a movement is `judgeSiteMovement`, called by the ONE writer of both engines (`writeMovement`
 * in `inventory/movement.ts`, through `assertSiteMovement`; D01 §12), so no path that writes a
 * movement can skip it; every caller asks it first for a structured answer. The negative rule is `siteAllowsNegative`,
 * read through `allowNegativeStockAt`. A stock quantity is never stored here: on-hand is
 * always the live `SUM(stock_movement.qty)` (OP13), read by `warehouseOnHand`.
 *
 * D278 (no prison): with `items.site_records` off (the default) every read here answers the item's own value and no
 * site row is read, so every movement and line behaves exactly as before. Turning the key off hides the rows and
 * deletes nothing. §H-TENANT on every query.
 *
 * R2 (one fact, one source): `track_stock` stays the fact every reader reads; `item.stock_type` is the input and the
 * triggers of `itemSiteSchema.ts` are the one writer of the pair. A site `stock_type` is resolved inside
 * `movesStock()` only.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { automationFireOrigin } from '../access/accessWrite.js';
import { expectsSomething, siteChanges, siteExpectedShape, valueChanged } from './itemExpected.js';
import type { ChangedValue } from './itemExpected.js';

/** The item's stock type (kopf-stock-type). Only `stocked` sets `track_stock = 1`. */
export const ITEM_STOCK_TYPES = ['stocked', 'not_stocked', 'set', 'made', 'bought', 'transferred'] as const;
export type ItemStockType = (typeof ITEM_STOCK_TYPES)[number];
/** The site's stock type (ort-stock-type): how the item is kept in this warehouse; null means the item's. */
export const SITE_STOCK_TYPES = ['stocked', 'bought', 'made', 'transferred', 'not_kept'] as const;
export type SiteStockType = (typeof SITE_STOCK_TYPES)[number];
/** A sale or purchase block (ort-block). */
export const BLOCK_LEVELS = ['none', 'warn', 'refuse'] as const;
export type BlockLevel = (typeof BLOCK_LEVELS)[number];
/** The site's negative-stock rule (ort-negative). */
export const ALLOW_NEGATIVE_VALUES = ['inherit', 'yes', 'no'] as const;
export type AllowNegative = (typeof ALLOW_NEGATIVE_VALUES)[number];

const BLOCK_REASON_MAX = 500;

export function isItemStockType(x: unknown): x is ItemStockType {
  return typeof x === 'string' && (ITEM_STOCK_TYPES as readonly string[]).includes(x);
}
function isSiteStockType(x: unknown): x is SiteStockType {
  return typeof x === 'string' && (SITE_STOCK_TYPES as readonly string[]).includes(x);
}
export function isBlockLevel(x: unknown): x is BlockLevel {
  return typeof x === 'string' && (BLOCK_LEVELS as readonly string[]).includes(x);
}
function isAllowNegative(x: unknown): x is AllowNegative {
  return typeof x === 'string' && (ALLOW_NEGATIVE_VALUES as readonly string[]).includes(x);
}

/** The item's stock type as stored, or as `track_stock` gives it for a row written before G3 (null). */
export function effectiveStockType(row: { stock_type?: string | null; track_stock: number }): string {
  if (typeof row.stock_type === 'string' && row.stock_type.length > 0) return row.stock_type;
  return row.track_stock === 1 ? 'stocked' : 'not_stocked';
}

/** `items.site_records`: off (default) means no site row is ever read. */
export function siteRecordsOn(ctx: WorkspaceContext): boolean {
  return getSetting<string>(ctx, 'items.site_records') === 'on';
}

interface SiteRow {
  id: string;
  workspace_id: string;
  item_id: string;
  warehouse_id: string;
  stock_type: string | null;
  purchase_block: string | null;
  purchase_block_reason: string | null;
  allow_negative: string | null;
  preferred_supplier_id: string | null;
  reorder_point_qty: number | null;
  min_order_qty: number | null;
  safety_stock_qty: number | null;
  lead_time_days: number | null;
  default_location_id: string | null;
  created_at: string;
  updated_at: string;
  updated_by: string | null;
}

/**
 * US-D00.45: the non-money site fields, input name to column. Each is a plain value with its own rule
 * (`siteFieldProblem`); null clears it (the fallback of the story's table applies), absent keeps it. None of them
 * decides an amount, a tax code, an account or whether a line may post: they are waived in
 * `ITEM_SITE_COLUMN_WAIVERS` with their reason.
 *
 * A field stands here only while something reads it (review of 23.12.2026; the readers are named and checked in
 * `test/masterdata/item-site.test.mjs`). `buyer_id`, `planner_id`, `gr_days`, `origin_country`, `count_cycle_days` and
 * `commit_rule` keep their columns and stored values, and no write touches them; each comes back with its reader.
 */
export const SITE_PLAIN_FIELDS = {
  preferredSupplierId: 'preferred_supplier_id',
  reorderPointQty: 'reorder_point_qty',
  minOrderQty: 'min_order_qty',
  safetyStockQty: 'safety_stock_qty',
  leadTimeDays: 'lead_time_days',
  defaultLocationId: 'default_location_id',
} as const;
export type SitePlainField = keyof typeof SITE_PLAIN_FIELDS;
const SITE_PLAIN_ENTRIES = Object.entries(SITE_PLAIN_FIELDS) as [SitePlainField, (typeof SITE_PLAIN_FIELDS)[SitePlainField]][];

/** The whole-unit quantities and the day counts (US-D00.45): integers `>= 0`, never a float. */
const SITE_INTEGER_FIELDS: ReadonlySet<SitePlainField> = new Set([
  'reorderPointQty', 'minOrderQty', 'safetyStockQty', 'leadTimeDays',
]);
const SITE_INTEGER_MAX = 1_000_000_000;

function mapSite(r: SiteRow) {
  return {
    id: r.id,
    itemId: r.item_id,
    warehouseId: r.warehouse_id,
    stockType: r.stock_type,
    purchaseBlock: r.purchase_block,
    purchaseBlockReason: r.purchase_block_reason,
    allowNegative: r.allow_negative,
    preferredSupplierId: r.preferred_supplier_id,
    reorderPointQty: r.reorder_point_qty,
    minOrderQty: r.min_order_qty,
    safetyStockQty: r.safety_stock_qty,
    leadTimeDays: r.lead_time_days,
    defaultLocationId: r.default_location_id,
    updatedAt: r.updated_at,
    updatedBy: r.updated_by,
  };
}

function readSiteRow(ctx: WorkspaceContext, itemId: string, warehouseId: string): SiteRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM item_site WHERE workspace_id = ? AND item_id = ? AND warehouse_id = ?')
    .get(ctx.workspaceId, itemId, warehouseId) as SiteRow | undefined;
}

/** The site row the engine reads, or undefined: none while `items.site_records` is off (D278). */
export function activeSiteRow(ctx: WorkspaceContext, itemId: string, warehouseId: string | null): SiteRow | undefined {
  if (warehouseId === null || !siteRecordsOn(ctx)) return undefined;
  return readSiteRow(ctx, itemId, warehouseId);
}

/** The warehouse a stock location belongs to, or null for a flat location no warehouse owns (J00). */
export function warehouseOfLocation(ctx: WorkspaceContext, locationId: string | null | undefined): string | null {
  if (typeof locationId !== 'string' || locationId.length === 0) return null;
  const row = ctx.store.db
    .prepare('SELECT warehouse_id FROM stock_location WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, locationId) as { warehouse_id: string | null } | undefined;
  return row?.warehouse_id ?? null;
}

/** Live on-hand of one item in one warehouse, summed over its locations (OP13: never a stored figure). */
export function warehouseOnHand(ctx: WorkspaceContext, itemId: string, warehouseId: string): number {
  const row = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(m.qty), 0) AS n FROM stock_movement m
         JOIN stock_location l ON l.workspace_id = m.workspace_id AND l.id = m.location_id
        WHERE m.workspace_id = ? AND m.item_id = ? AND l.warehouse_id = ?`,
    )
    .get(ctx.workspaceId, itemId, warehouseId) as { n: number };
  return row.n;
}

interface ItemTypeRow {
  id: string;
  track_stock: number;
  stock_type: string | null;
  is_sold: number;
  is_purchased: number;
  sale_block: string | null;
  sale_block_reason: string | null;
}

function readItemType(ctx: WorkspaceContext, itemId: string): ItemTypeRow | undefined {
  return ctx.store.db
    .prepare(
      'SELECT id, track_stock, stock_type, is_sold, is_purchased, sale_block, sale_block_reason FROM item WHERE workspace_id = ? AND id = ?',
    )
    .get(ctx.workspaceId, itemId) as ItemTypeRow | undefined;
}

/**
 * THE ONE ANSWER to "does this item move stock in this warehouse" (R2). `track_stock` is the fact; a site whose
 * stock type is `not_kept` keeps nothing, so nothing moves there. Every other site value (stocked, bought, made,
 * transferred) says how the item is replenished there and moves stock exactly as the item does. With the key off,
 * or no warehouse, or no row, it is `track_stock`, exactly today.
 */
export function movesStock(ctx: WorkspaceContext, itemId: string, warehouseId: string | null = null): boolean {
  const item = readItemType(ctx, itemId);
  if (item === undefined || item.track_stock !== 1) return false;
  const site = activeSiteRow(ctx, itemId, warehouseId);
  return site?.stock_type !== 'not_kept';
}

export interface SiteWarning {
  code: 'item_not_kept_here';
  itemId: string;
  warehouseId: string;
}

/**
 * What a stock movement is, as the ONE writer sees it (D299, 20.12.2026). Every field is read off the row the writer is
 * about to insert or is an engine fact; there is NO caller-supplied reference here (no `ref_kind`, no
 * `source_document_*`): whether a movement may pass is never derived from an older document it names. The guard in
 * `test/masterdata/item-site-chokepoint.test.mjs` fails this type the day it carries one.
 */
export interface SiteMovementFacts {
  itemId: string;
  locationId: string;
  /** Signed: > 0 inbound, < 0 outbound, 0 a cost-only movement (never judged). */
  qty: number;
  /**
   * D299 rule 1a: the earlier OUTBOUND movement this inbound row reverses, as the engine reversal writes it into
   * `ref_movement_id` (D01 `cancelsMovementId`, an engine-only option: the delivery-note cancel, the POS return). A
   * movement id the engine wrote, never a caller-typed reference. Null on every other movement.
   */
  reversesMovementId: string | null;
  /** D299 rule 1b: the granted override (`overrideBlock` stamp, `items.blocks.override`), decided at the verb. */
  override: BlockWarningStamp | null;
}

/**
 * D299 rule 1a: the inbound row reverses one specific earlier OUTBOUND movement of this item from this same location,
 * and stays within what is left of it: the original quantity minus what earlier reversals (rows naming it in
 * `ref_movement_id`) already put back. §H-TENANT.
 */
function reversesEarlierOutbound(ctx: WorkspaceContext, m: SiteMovementFacts): boolean {
  if (m.reversesMovementId === null) return false;
  const original = ctx.store.db
    .prepare('SELECT item_id, location_id, qty FROM stock_movement WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, m.reversesMovementId) as { item_id: string; location_id: string; qty: number } | undefined;
  if (original === undefined || original.item_id !== m.itemId || original.location_id !== m.locationId || original.qty >= 0) return false;
  const reversed = (
    ctx.store.db
      .prepare('SELECT COALESCE(SUM(qty), 0) AS n FROM stock_movement WHERE workspace_id = ? AND ref_movement_id = ? AND qty > 0')
      .get(ctx.workspaceId, m.reversesMovementId) as { n: number }
  ).n;
  return m.qty <= -original.qty - reversed;
}

/** The refusal of an inbound movement into a site that refuses it, with the verdict an override would name. */
function inboundRefusal(m: SiteMovementFacts, site: SiteRow, warehouseId: string): { verdict: BlockVerdict; refusal: Result } | undefined {
  if (site.stock_type === 'not_kept') {
    return {
      verdict: { scope: 'site_stock_type', level: 'refuse', reason: null },
      refusal: err('item_not_kept_here', { itemId: m.itemId, warehouseId, locationId: m.locationId }),
    };
  }
  if (site.purchase_block === 'refuse') {
    return {
      verdict: { scope: 'purchase_block', level: 'refuse', reason: site.purchase_block_reason },
      refusal: err('item_blocked_for_purchase', { itemId: m.itemId, warehouseId, locationId: m.locationId, scope: 'purchase_block', reason: site.purchase_block_reason }),
    };
  }
  return undefined;
}

export type SiteVerdict = { refusal: Result; verdict: BlockVerdict } | { warning: SiteWarning } | undefined;

/**
 * THE SITE RULE OF ONE STOCK MOVEMENT (D299, coordinator decision of 20.12.2026; US-D00.44, .46), judged by the ONE
 * writer of both engines (`assertSiteMovement` inside `writeMovement`) and asked first by every caller for a
 * structured answer. KISS: no promise, no "issued before" or "existed before" judgement, no caller reference.
 * Undefined when no rule of the warehouse applies (key off, no row, no rule: exactly today, D278).
 *
 *  - Rule 1, INBOUND into a `not_kept` site or a site whose `purchase_block` is `refuse`: refused
 *    (`item_not_kept_here`, `item_blocked_for_purchase`) with exactly two exceptions: (a) the engine reversal of one
 *    earlier outbound movement from this location (`reversesEarlierOutbound`), (b) the granted override.
 *  - Rule 2, OUTBOUND from a `not_kept` site: allowed with the warning, so the warehouse can be emptied (transfer out,
 *    issue, delivery note, count down). A purchase block never stops goods leaving.
 */
export function judgeSiteMovement(ctx: WorkspaceContext, m: SiteMovementFacts): SiteVerdict {
  if (m.qty === 0) return undefined;
  const warehouseId = warehouseOfLocation(ctx, m.locationId);
  const site = activeSiteRow(ctx, m.itemId, warehouseId);
  if (site === undefined || warehouseId === null) return undefined;
  const notKept = site.stock_type === 'not_kept';
  const warning: { warning: SiteWarning } = { warning: { code: 'item_not_kept_here', itemId: m.itemId, warehouseId } };
  if (m.qty < 0) return notKept ? warning : undefined;
  const refused = inboundRefusal(m, site, warehouseId);
  if (refused === undefined) return undefined;
  if (reversesEarlierOutbound(ctx, m)) return notKept ? warning : undefined;
  if (m.override !== null && m.override.overridden) return notKept ? warning : undefined;
  return refused;
}

/**
 * The verb boundary's question (D299): the verdict of the movement, and when it is refused and the person asked for
 * an override (`overrideBlock`), the ONE override decision (`overrideBlock`: key, right, reason). A granted override
 * answers the stamp the caller hands to the writer (`override`), which records it once when it writes the row.
 */
export function decideSiteMovement(
  ctx: WorkspaceContext,
  m: Omit<SiteMovementFacts, 'override'>,
  ask: BlockOverrideAsk = {},
): { refusal: Result } | { warning: SiteWarning | null; override: BlockWarningStamp | null } {
  const verdict = judgeSiteMovement(ctx, { ...m, override: null });
  if (verdict === undefined) return { warning: null, override: null };
  if ('warning' in verdict) return { warning: verdict.warning, override: null };
  const decided = overrideBlock(ctx, verdict.verdict, ask, verdict.refusal);
  if ('refusal' in decided) return decided;
  const after = judgeSiteMovement(ctx, { ...m, override: decided.stamp });
  return { warning: after !== undefined && 'warning' in after ? after.warning : null, override: decided.stamp };
}

/**
 * The writer's half of rule 1b: a row written under a granted override is recorded once in `item_block_override`
 * (D287), the movement being the line. Called by `writeMovement` right after the INSERT, inside the verb's
 * transaction, so a replay (which never reaches the writer) never records twice.
 */
export function recordMovementOverride(ctx: WorkspaceContext, m: SiteMovementFacts, movementId: string): void {
  if (m.override === null || !m.override.overridden) return;
  auditBlockOverride(ctx, { itemId: m.itemId, lineKind: 'stock_movement', lineId: movementId, stamp: m.override });
}

/** The refusal a stock writer meets when a caller skipped the question: thrown so the transaction writes nothing. */
export class SiteMovementRefused extends Error {
  constructor(readonly result: Result) {
    super('site_movement_refused');
  }
}

/**
 * The chokepoint call of the ONE writer of both engines (`writeMovement` in
 * `inventory/movement.ts`): a movement the site rule refuses never reaches the table, whichever path built it. Every
 * caller asks `judgeSiteMovement` first and answers the refusal itself; this throw is the backstop, guarded by
 * `test/masterdata/item-site-chokepoint.test.mjs`.
 */
export function assertSiteMovement(ctx: WorkspaceContext, m: SiteMovementFacts): void {
  const verdict = judgeSiteMovement(ctx, m);
  if (verdict !== undefined && 'refusal' in verdict) throw new SiteMovementRefused(verdict.refusal);
}

/**
 * The site's negative-stock rule (ort-negative) for one item at one location: true or false when
 * `inventory.negative_by_site` is on and the item's row in that warehouse says yes or no, else null (the company's
 * `allow_negative_stock` applies, exactly today).
 */
export function siteAllowsNegative(ctx: WorkspaceContext, itemId: string, locationId: string): boolean | null {
  if (getSetting<string>(ctx, 'inventory.negative_by_site') !== 'on') return null;
  const site = activeSiteRow(ctx, itemId, warehouseOfLocation(ctx, locationId));
  if (site === undefined || site.allow_negative === null || site.allow_negative === 'inherit') return null;
  return site.allow_negative === 'yes';
}

// --- the line checks (US-D00.46: three scopes of one block check, the strictest wins) -------------------------

export interface BlockVerdict {
  /** The scope that spoke: `sale_block` (the company row), `purchase_block` or `site_stock_type` (the site row). */
  scope: 'sale_block' | 'purchase_block' | 'site_stock_type';
  level: BlockLevel;
  reason: string | null;
}

/**
 * R1: the block warning a line keeps (`block_warning`), stamped at fill and read by every later boundary (the print
 * of the warning list), never the live item. `level` is the block that spoke; `overridden` is true when a `refuse`
 * was overridden once (`override_item_block`, `items.blocks.override`), with the person's reason when one was given.
 */
export interface BlockWarningStamp {
  scope: 'sale_block' | 'purchase_block' | 'site_stock_type';
  level: 'warn' | 'refuse';
  reason: string | null;
  overridden: boolean;
  overrideReason: string | null;
  at: string;
}

/** The stamp as the line column stores it (one JSON text), or null for no warning. */
export function blockWarningText(stamp: BlockWarningStamp | null): string | null {
  return stamp === null ? null : JSON.stringify(stamp);
}

/** The stored stamp read back (a malformed text reads as null: the column is written only by `blockWarningText`). */
export function parseBlockWarning(text: unknown): BlockWarningStamp | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  try {
    const v = JSON.parse(text) as BlockWarningStamp;
    return typeof v === 'object' && v !== null && typeof v.scope === 'string' ? v : null;
  } catch {
    return null;
  }
}

/** A per-line override of a `refuse` block (US-D00.46): asked for with `overrideBlock: true`. */
export interface BlockOverrideAsk {
  overrideBlock?: boolean | null | undefined;
  overrideReason?: string | null | undefined;
}

const OVERRIDE_REASON_MAX = 500;

/**
 * THE ONE OVERRIDE of a `refuse` block (US-D00.46, D172, D287), for a sales and a purchase line alike. Without an ask
 * it answers the block's own refusal (exactly today). With one: `items.blocks.override` off refuses as without one;
 * the actor must hold `override_item_block` (padlocked, owner-only by default); under `by_right_reason` a reason is
 * required (`reason_required`). A granted override answers the stamp the line keeps; the caller audits it
 * (`auditBlockOverride`) when it writes the line, so a preview never audits and a replay never audits twice.
 */
export function overrideBlock(
  ctx: WorkspaceContext,
  verdict: BlockVerdict,
  ask: BlockOverrideAsk,
  refusal: Result,
): { refusal: Result } | { stamp: BlockWarningStamp } {
  if (ask.overrideBlock !== true) return { refusal };
  const mode = getSetting<string>(ctx, 'items.blocks.override');
  if (mode !== 'by_right' && mode !== 'by_right_reason') {
    return { refusal: { ...refusal, override: 'off', setting: 'items.blocks.override' } as Result };
  }
  // A stored rule fires as its author, so it would override with no person present: the override is a person's act.
  if (automationFireOrigin() !== null) return { refusal: { ...refusal, override: 'person_only' } as Result };
  const right = ctx.capabilities.assert('override_item_block');
  if (!right.ok) return { refusal: right };
  const reason = typeof ask.overrideReason === 'string' && ask.overrideReason.trim().length > 0 ? ask.overrideReason.trim() : null;
  if (reason !== null && reason.length > OVERRIDE_REASON_MAX) return { refusal: err('text_too_long', { field: 'overrideReason', max: OVERRIDE_REASON_MAX }) };
  if (mode === 'by_right_reason' && reason === null) return { refusal: err('reason_required', { field: 'overrideReason', setting: 'items.blocks.override' }) };
  return {
    stamp: { scope: verdict.scope, level: 'refuse', reason: verdict.reason, overridden: true, overrideReason: reason, at: ctx.clock.now() },
  };
}

/**
 * The record of one granted override, once per written line (the verb's transaction holds it). D287 (critic F6): the
 * act is kept with its reason in `item_block_override` and the audit row names that record (the `receipt_override`
 * pattern), so the trail answers who overrode which block on which line, and why. `overrideBlock` already refused an
 * ask without a reason under `by_right_reason`; a stamp without one here is refused the same way, so no path records
 * a reasonless override where reasons are asked for.
 */
export function auditBlockOverride(ctx: WorkspaceContext, o: { itemId: string; lineKind: 'po_line' | 'dn_line' | 'stock_movement'; lineId: string; stamp: BlockWarningStamp }): void {
  const reason = o.stamp.overrideReason;
  if (reason === null && getSetting<string>(ctx, 'items.blocks.override') === 'by_right_reason') {
    throw new Error('reason_required: an override of a refuse block under by_right_reason must carry its reason');
  }
  const id = ctx.ids.next('blockov');
  const at = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO item_block_override (id, workspace_id, item_id, scope, block_reason, reason, line_kind, line_id, actor, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, ctx.workspaceId, o.itemId, o.stamp.scope, o.stamp.reason, reason, o.lineKind, o.lineId, ctx.actor, at);
  ctx.audit.record({ entityKind: 'item_block_override', entityId: id, action: 'override_item_block', actor: ctx.actor, at });
}

/** The stamp of a `warn` block (it never refuses): the line keeps it. */
export function warnStamp(ctx: WorkspaceContext, verdict: BlockVerdict): BlockWarningStamp {
  return { scope: verdict.scope, level: 'warn', reason: verdict.reason, overridden: false, overrideReason: null, at: ctx.clock.now() };
}

/**
 * D299 rules 2 and 3: the block one delivery-note line meets when it ships from a location. The item's sale block
 * (`sale_block`, the company row): `refuse` is `item_blocked_for_sale` unless the person's override is granted
 * (`overrideBlock`), and the overridden stamp is the line's; else a warehouse that no longer keeps the item ships with
 * the `site_stock_type` warning (rule 2, the warehouse is being emptied); else a `warn` sale block ships with its
 * warning. Null when nothing applies, so a book without blocks stamps nothing (D278). No order date is read.
 */
export function deliveryLineDecision(
  ctx: WorkspaceContext,
  itemId: string,
  locationId: string,
  position: number,
  ask: BlockOverrideAsk = {},
): { refusal: Result } | { stamp: BlockWarningStamp | null } {
  const item = readItemType(ctx, itemId);
  const sale = item === undefined ? null : saleBlockOf(item);
  if (sale !== null && sale.level === 'refuse') {
    const refusal = err('item_blocked_for_sale', { position, itemId, scope: sale.scope, reason: sale.reason });
    const decided = overrideBlock(ctx, sale, ask, refusal);
    return 'refusal' in decided ? decided : { stamp: decided.stamp };
  }
  const site = activeSiteRow(ctx, itemId, warehouseOfLocation(ctx, locationId));
  if (site?.stock_type === 'not_kept') {
    return { stamp: { scope: 'site_stock_type', level: 'warn', reason: null, overridden: false, overrideReason: null, at: ctx.clock.now() } };
  }
  return { stamp: sale === null ? null : warnStamp(ctx, sale) };
}

/** A sales line's block, or null when none applies. `refuse` is the caller's to turn into a refusal. */
export function saleBlockOf(item: { sale_block?: string | null; sale_block_reason?: string | null }): BlockVerdict | null {
  const level = item.sale_block;
  if (level !== 'warn' && level !== 'refuse') return null;
  return { scope: 'sale_block', level, reason: item.sale_block_reason ?? null };
}

/**
 * A purchase line for an item received into a location (US-D00.41 `is_purchased`, US-D00.46 `purchase_block`):
 * `item_not_purchasable` when the item is not bought, `item_blocked_for_purchase` when the receiving warehouse's
 * row refuses it. Answers the warn verdict for the caller to carry; undefined when the line may be written.
 */
export function purchaseLineProblem(
  ctx: WorkspaceContext,
  itemId: string,
  locationId: string | null | undefined,
  position: number,
  ask: BlockOverrideAsk = {},
): { refusal: Result } | { warning: BlockVerdict; stamp: BlockWarningStamp } | undefined {
  const item = readItemType(ctx, itemId);
  if (item === undefined) return undefined;
  if (item.is_purchased === 0) return { refusal: err('item_not_purchasable', { position, itemId }) };
  const site = activeSiteRow(ctx, itemId, warehouseOfLocation(ctx, locationId));
  if (site === undefined) return undefined;
  // A warehouse that does not keep the item takes no new purchase line for it (US-D00.44), unless the one override
  // is granted (D299 rule 1b: the same override that lets its receipt in).
  if (site.stock_type === 'not_kept') {
    const verdict: BlockVerdict = { scope: 'site_stock_type', level: 'refuse', reason: null };
    const decided = overrideBlock(ctx, verdict, ask, err('item_not_kept_here', { position, itemId, warehouseId: site.warehouse_id }));
    if ('refusal' in decided) return decided;
    return { warning: verdict, stamp: decided.stamp };
  }
  if (site.purchase_block === 'refuse') {
    const verdict: BlockVerdict = { scope: 'purchase_block', level: 'refuse', reason: site.purchase_block_reason };
    const refusal = err('item_blocked_for_purchase', {
      position,
      itemId,
      warehouseId: site.warehouse_id,
      scope: 'purchase_block',
      reason: site.purchase_block_reason,
    });
    const decided = overrideBlock(ctx, verdict, ask, refusal);
    if ('refusal' in decided) return decided;
    return { warning: verdict, stamp: decided.stamp };
  }
  if (site.purchase_block === 'warn') {
    const verdict: BlockVerdict = { scope: 'purchase_block', level: 'warn', reason: site.purchase_block_reason };
    return { warning: verdict, stamp: warnStamp(ctx, verdict) };
  }
  return undefined;
}

/**
 * use-site (US-D00.45, .46) on a purchase line: the lead time the receiving warehouse's row names, while
 * `items.site_records` is on; null otherwise and the supplier price's lead time applies, exactly as before.
 */
export function siteLeadTimeFor(ctx: WorkspaceContext, itemId: string | null, locationId: string | null | undefined): number | null {
  if (itemId === null) return null;
  const site = activeSiteRow(ctx, itemId, warehouseOfLocation(ctx, locationId));
  return site?.lead_time_days ?? null;
}

// --- the reorder proposal per warehouse (US-D00.45; its one reader is `procurement/reorder.ts`) -------------------

/** One warehouse that plans an item by its own values: at least one of the four is set, the others are null. */
export interface SitePlanningRow {
  itemId: string;
  warehouseId: string;
  warehouseName: string;
  reorderPointQty: number | null;
  safetyStockQty: number | null;
  minOrderQty: number | null;
  preferredSupplierId: string | null;
  /** False when nothing may be bought into the warehouse: archived, `not_kept`, a purchase block that refuses, or no live place. */
  buysHere: boolean;
}

/**
 * Every (item, warehouse) of this company with a reorder value of its own, by item; empty while
 * `items.site_records` is off, so the proposal is then exactly the one before (D278). §H-TENANT.
 */
export function sitePlanningRows(ctx: WorkspaceContext): Map<string, SitePlanningRow[]> {
  const out = new Map<string, SitePlanningRow[]>();
  if (!siteRecordsOn(ctx)) return out;
  const rows = ctx.store.db
    .prepare(
      `SELECT s.item_id AS itemId, s.warehouse_id AS warehouseId, w.name AS warehouseName, s.reorder_point_qty AS reorderPointQty,
              s.safety_stock_qty AS safetyStockQty, s.min_order_qty AS minOrderQty, s.preferred_supplier_id AS preferredSupplierId,
              (w.active = 1 AND COALESCE(s.stock_type, '') <> 'not_kept' AND COALESCE(s.purchase_block, 'none') <> 'refuse'
               AND EXISTS (SELECT 1 FROM stock_location l WHERE l.workspace_id = s.workspace_id AND l.warehouse_id = s.warehouse_id AND l.archived = 0)) AS buysHere
         FROM item_site s
         JOIN warehouse w ON w.workspace_id = s.workspace_id AND w.id = s.warehouse_id
        WHERE s.workspace_id = ?
          AND (s.reorder_point_qty IS NOT NULL OR s.safety_stock_qty IS NOT NULL OR s.min_order_qty IS NOT NULL OR s.preferred_supplier_id IS NOT NULL)
        ORDER BY s.item_id, w.name, s.warehouse_id`,
    )
    .all(ctx.workspaceId) as (Omit<SitePlanningRow, 'buysHere'> & { buysHere: number })[];
  for (const r of rows) out.set(r.itemId, [...(out.get(r.itemId) ?? []), { ...r, buysHere: r.buysHere === 1 }]);
  return out;
}

/**
 * Whether the item is kept anywhere besides `warehouseIds`: a live place there has had a movement of it, or its
 * warehouse has a row for it, and that warehouse does not say `not_kept`. Only then does the item's own reorder point
 * still ask for stock beside the warehouses that plan by themselves. Read while `items.site_records` is on. §H-TENANT.
 */
export function itemKeptOutside(ctx: WorkspaceContext, itemId: string, warehouseIds: readonly string[]): boolean {
  const others = warehouseIds.map(() => '?').join(', ');
  const moved = ctx.store.db
    .prepare(
      `SELECT 1 FROM stock_movement m
         JOIN stock_location l ON l.workspace_id = m.workspace_id AND l.id = m.location_id
         LEFT JOIN warehouse w ON w.workspace_id = l.workspace_id AND w.id = l.warehouse_id
         LEFT JOIN item_site s ON s.workspace_id = m.workspace_id AND s.item_id = m.item_id AND s.warehouse_id = l.warehouse_id
        WHERE m.workspace_id = ? AND m.item_id = ? AND COALESCE(l.warehouse_id, '') NOT IN (${others})
          AND (w.active = 1 OR (l.warehouse_id IS NULL AND l.archived = 0)) AND COALESCE(s.stock_type, '') <> 'not_kept'
        LIMIT 1`,
    )
    .get(ctx.workspaceId, itemId, ...warehouseIds);
  if (moved !== undefined) return true;
  const row = ctx.store.db
    .prepare(
      `SELECT 1 FROM item_site s
         JOIN warehouse w ON w.workspace_id = s.workspace_id AND w.id = s.warehouse_id AND w.active = 1
        WHERE s.workspace_id = ? AND s.item_id = ? AND s.warehouse_id NOT IN (${others}) AND COALESCE(s.stock_type, '') <> 'not_kept'
        LIMIT 1`,
    )
    .get(ctx.workspaceId, itemId, ...warehouseIds);
  return row !== undefined;
}

// --- the verbs ---------------------------------------------------------------------------------------------

export interface ItemSiteSetInput {
  itemId?: string;
  warehouseId?: string;
  /** null clears the field (the item's value applies again); absent keeps it. */
  stockType?: string | null;
  purchaseBlock?: string | null;
  purchaseBlockReason?: string | null;
  allowNegative?: string | null;
  /** US-D00.45: the non-money site fields; null clears one, absent keeps it. */
  preferredSupplierId?: string | null;
  reorderPointQty?: number | null;
  minOrderQty?: number | null;
  safetyStockQty?: number | null;
  leadTimeDays?: number | null;
  defaultLocationId?: string | null;
  /** US-D00.72: the values the caller saw in this warehouse, by field name; no row of its own reads as null for each. */
  expected?: unknown;
  idempotencyKey?: string;
}

/**
 * US-D00.45: the rule of one non-money site field, read against this workspace only (§H-TENANT): a supplier is a
 * vendor contact of this company (`supplier_wrong_company`), the bin a location of THIS warehouse
 * (`location_wrong_warehouse`), quantities and days whole and `>= 0`. Null clears and always passes.
 */
function siteFieldProblem(ctx: WorkspaceContext, field: SitePlainField, value: unknown, warehouseId: string): Result | null {
  if (value === null || value === undefined) return null;
  if (SITE_INTEGER_FIELDS.has(field)) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > SITE_INTEGER_MAX) {
      return err('invalid_input', { field, reason: 'a whole number >= 0' });
    }
    return null;
  }
  if (typeof value !== 'string' || value.length === 0) return err('invalid_input', { field });
  switch (field) {
    case 'preferredSupplierId': {
      const c = ctx.store.db
        .prepare("SELECT id FROM contact WHERE workspace_id = ? AND id = ? AND party_role IN ('vendor', 'both')")
        .get(ctx.workspaceId, value);
      return c === undefined ? err('supplier_wrong_company', { field, contactId: value }) : null;
    }
    case 'defaultLocationId': {
      const l = ctx.store.db
        .prepare('SELECT warehouse_id, archived FROM stock_location WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, value) as { warehouse_id: string | null; archived: number } | undefined;
      if (l === undefined) return err('not_found', { field, locationId: value });
      if (l.warehouse_id !== warehouseId || l.archived === 1) return err('location_wrong_warehouse', { field, locationId: value, warehouseId });
      return null;
    }
    default:
      return null;
  }
}

function settingOff(): Result {
  return err('setting_off', { setting: 'items.site_records', value: 'off' });
}

/**
 * `item_site_set` (US-D00.44, .45, .46): upsert the row of one (item, warehouse), never an error for an existing
 * triple (R5). A stock type that changes while the warehouse holds the item is `stock_type_in_use`, decided by ONE
 * guarded write that checks the on-hand in the same statement, so a movement booked in between cannot slip through.
 * A replay of the key answers the first result and writes nothing. Posts nothing.
 */
export function itemSiteSet(ctx: WorkspaceContext, input: ItemSiteSetInput, opts: { memoVerb?: string } = {}): Result {
  // With an expectation the row is read, compared and written under one lock, so nothing moves in between.
  return expectsSomething(input.expected) ? ctx.store.tx(() => siteSet(ctx, input, opts)) : siteSet(ctx, input, opts);
}

/** The values of `expected` that no longer stand in the row of one warehouse, for a write that leaves `leaves`. */
export function siteMoved(ctx: WorkspaceContext, itemId: string, warehouseId: string, expected: unknown, leaves?: ItemSiteSetInput): ChangedValue[] {
  if (!expectsSomething(expected)) return [];
  const row = readSiteRow(ctx, itemId, warehouseId);
  return siteChanges(expected, row === undefined ? undefined : mapSite(row), leaves as Record<string, unknown> | undefined);
}

/** US-D00.72: what `expected` refuses before a draft is filed. Everything else is judged when the write runs, as before. */
export function itemSiteExpectedProblem(ctx: WorkspaceContext, input: ItemSiteSetInput): Err | null {
  const shape = siteExpectedShape(input.expected);
  if (shape) return shape;
  const { itemId, warehouseId } = input;
  if (typeof itemId !== 'string' || typeof warehouseId !== 'string' || !siteRecordsOn(ctx) || readItemType(ctx, itemId) === undefined) return null;
  const changed = siteMoved(ctx, itemId, warehouseId, input.expected, input);
  return changed.length > 0 ? valueChanged({ itemId, warehouseId }, changed) : null;
}

function siteSet(ctx: WorkspaceContext, input: ItemSiteSetInput, opts: { memoVerb?: string }): Result {
  // `item_copy_to_sites` writes each target through here, memoised under its own verb (never the caller's own
  // `item_site_set` keys).
  const memoVerb = opts.memoVerb ?? 'item_site_set';
  if (typeof input.itemId !== 'string' || input.itemId.length === 0) return err('invalid_input', { field: 'itemId' });
  if (typeof input.warehouseId !== 'string' || input.warehouseId.length === 0) return err('invalid_input', { field: 'warehouseId' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  if (input.stockType !== undefined && input.stockType !== null && !isSiteStockType(input.stockType)) {
    return err('invalid_input', { field: 'stockType', allowed: [...SITE_STOCK_TYPES] });
  }
  if (input.purchaseBlock !== undefined && input.purchaseBlock !== null && !isBlockLevel(input.purchaseBlock)) {
    return err('invalid_input', { field: 'purchaseBlock', allowed: [...BLOCK_LEVELS] });
  }
  if (input.allowNegative !== undefined && input.allowNegative !== null && !isAllowNegative(input.allowNegative)) {
    return err('invalid_input', { field: 'allowNegative', allowed: [...ALLOW_NEGATIVE_VALUES] });
  }
  if (typeof input.purchaseBlockReason === 'string' && input.purchaseBlockReason.length > BLOCK_REASON_MAX) {
    return err('invalid_input', { field: 'purchaseBlockReason', max: BLOCK_REASON_MAX });
  }
  const shape = siteExpectedShape(input.expected);
  if (shape) return shape;
  const itemId = input.itemId;
  const warehouseId = input.warehouseId;
  // A replay answers the first result before any state-dependent check (a retry of a done act never refuses).
  const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, input.idempotencyKey, memoVerb);
  if (replay !== undefined) return replay;
  // A refusal is never memoised under the key (SR-B, US-A24.84): every check that can refuse runs before the memo,
  // and the guarded write's own refusal (a movement booked in between) aborts the memo's transaction by a throw.
  if (!siteRecordsOn(ctx)) return settingOff();
  const item = readItemType(ctx, itemId);
  if (item === undefined) return err('not_found', { itemId });
  const wh = ctx.store.db
    .prepare('SELECT id, active FROM warehouse WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, warehouseId) as { id: string; active: number } | undefined;
  if (wh === undefined) return err('not_found', { warehouseId });
  const existing = readSiteRow(ctx, itemId, warehouseId);
  if (wh.active !== 1 && existing === undefined) return err('warehouse_archived', { warehouseId });
  const changed = siteMoved(ctx, itemId, warehouseId, input.expected, input);
  if (changed.length > 0) return valueChanged({ itemId, warehouseId }, changed);
  for (const [field] of SITE_PLAIN_ENTRIES) {
    const problem = siteFieldProblem(ctx, field, input[field], warehouseId);
    if (problem) return problem;
  }
  // A site cannot keep an item the item itself does not stock: only `not_kept` (or clearing) fits a non-stock item.
  if (typeof input.stockType === 'string' && input.stockType !== 'not_kept' && item.track_stock !== 1) {
    return err('item_not_stockable', { itemId, stockType: input.stockType });
  }
  const nextStockType = input.stockType !== undefined ? input.stockType : existing?.stock_type ?? null;
  const stockTypeChanges = (existing?.stock_type ?? null) !== nextStockType;
  if (stockTypeChanges && warehouseOnHand(ctx, itemId, warehouseId) !== 0) {
    return err('stock_type_in_use', { itemId, warehouseId, onHand: warehouseOnHand(ctx, itemId, warehouseId) });
  }

  const run = (): Result => {
      const now = ctx.clock.now();
      const pick = <T>(next: T | undefined, current: T | null | undefined): T | null => (next !== undefined ? next : current ?? null);
      const values = {
        stock_type: nextStockType,
        purchase_block: pick(input.purchaseBlock, existing?.purchase_block),
        purchase_block_reason:
          input.purchaseBlockReason !== undefined
            ? typeof input.purchaseBlockReason === 'string' && input.purchaseBlockReason.trim().length > 0
              ? input.purchaseBlockReason.trim()
              : null
            : existing?.purchase_block_reason ?? null,
        allow_negative: pick(input.allowNegative, existing?.allow_negative),
      };
      const plain = SITE_PLAIN_ENTRIES.map(([field, column]) => [column, pick<string | number | null>(input[field], existing?.[column] as string | number | null | undefined)] as const);
      const plainCols = plain.map(([c]) => c);
      const plainVals = plain.map(([, v]) => v);
      const onHandIsZero = `(SELECT COALESCE(SUM(m.qty), 0) FROM stock_movement m
          JOIN stock_location l ON l.workspace_id = m.workspace_id AND l.id = m.location_id
         WHERE m.workspace_id = ? AND m.item_id = ? AND l.warehouse_id = ?) = 0`;
      if (existing === undefined) {
        // R5: the on-hand check is IN the write, so a movement booked since the read above refuses it.
        const id = ctx.ids.next('isite');
        const res = ctx.store.db
          .prepare(
            `INSERT INTO item_site (id, workspace_id, item_id, warehouse_id, stock_type, purchase_block, purchase_block_reason,
                                    allow_negative, ${plainCols.join(', ')}, created_at, updated_at, updated_by)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ${plainCols.map(() => '?').join(', ')}, ?, ?, ? WHERE ? = 0 OR ${onHandIsZero}`,
          )
          .run(
            id, ctx.workspaceId, itemId, warehouseId, values.stock_type, values.purchase_block, values.purchase_block_reason,
            values.allow_negative, ...plainVals, now, now, ctx.actor,
            stockTypeChanges ? 1 : 0, ctx.workspaceId, itemId, warehouseId,
          );
        if (res.changes !== 1) throw new SiteRaceLost();
      } else {
        const res = ctx.store.db
          .prepare(
            `UPDATE item_site SET stock_type = ?, purchase_block = ?, purchase_block_reason = ?, allow_negative = ?,
                    ${plainCols.map((c) => `${c} = ?`).join(', ')}, updated_at = ?, updated_by = ?
              WHERE workspace_id = ? AND id = ? AND stock_type IS ? AND (? = 0 OR ${onHandIsZero})`,
          )
          .run(
            values.stock_type, values.purchase_block, values.purchase_block_reason, values.allow_negative, ...plainVals, now, ctx.actor,
            ctx.workspaceId, existing.id, existing.stock_type, stockTypeChanges ? 1 : 0, ctx.workspaceId, itemId, warehouseId,
          );
        if (res.changes !== 1) throw new SiteRaceLost();
      }
      const row = readSiteRow(ctx, itemId, warehouseId) as SiteRow;
      return ok({ site: mapSite(row), created: existing === undefined });
  };
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, memoVerb, run);
  } catch (e) {
    if (e instanceof SiteRaceLost) return err('stock_type_in_use', { itemId, warehouseId });
    throw e;
  }
}

/** The guarded write lost to a movement booked in between: thrown so the memo's transaction writes nothing. */
class SiteRaceLost extends Error {}

/** `item_site_list`: the site rows of an item or a warehouse. With the key off it answers none (D278). */
export function itemSiteList(ctx: WorkspaceContext, input: { itemId?: string; warehouseId?: string } = {}): Result {
  if (!siteRecordsOn(ctx)) return ok({ siteRecords: 'off', sites: [] });
  const where = ['workspace_id = ?'];
  const params: string[] = [ctx.workspaceId];
  if (typeof input.itemId === 'string' && input.itemId.length > 0) {
    where.push('item_id = ?');
    params.push(input.itemId);
  }
  if (typeof input.warehouseId === 'string' && input.warehouseId.length > 0) {
    where.push('warehouse_id = ?');
    params.push(input.warehouseId);
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM item_site WHERE ${where.join(' AND ')} ORDER BY item_id, warehouse_id, id`)
    .all(...params) as SiteRow[];
  return ok({ siteRecords: 'on', sites: rows.map(mapSite) });
}

type Source = 'Lager' | 'Firma';

/**
 * `item_resolve` (US-D00.44): the value that applies for one item in one warehouse, each with the place it comes
 * from (`Lager`, the site row; `Firma`, the item), so a screen says where a number comes from. Per field, never per
 * row. Without a warehouse, or with the key off, every value is the item's.
 */
export function itemResolve(ctx: WorkspaceContext, input: { itemId?: string; warehouseId?: string } = {}): Result {
  if (typeof input.itemId !== 'string' || input.itemId.length === 0) return err('invalid_input', { field: 'itemId' });
  const item = readItemType(ctx, input.itemId);
  if (item === undefined) return err('not_found', { itemId: input.itemId });
  const warehouseId = typeof input.warehouseId === 'string' && input.warehouseId.length > 0 ? input.warehouseId : null;
  if (warehouseId !== null) {
    const wh = ctx.store.db.prepare('SELECT id FROM warehouse WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, warehouseId);
    if (wh === undefined) return err('not_found', { warehouseId });
  }
  const site = activeSiteRow(ctx, item.id, warehouseId);
  const field = <T>(siteValue: T | null | undefined, itemValue: T): { value: T; source: Source } =>
    siteValue !== null && siteValue !== undefined ? { value: siteValue, source: 'Lager' } : { value: itemValue, source: 'Firma' };
  const negativeOn = getSetting<string>(ctx, 'inventory.negative_by_site') === 'on';
  return ok({
    itemId: item.id,
    warehouseId,
    siteRecords: siteRecordsOn(ctx) ? 'on' : 'off',
    stockType: field<string>(site?.stock_type, effectiveStockType(item)),
    movesStock: movesStock(ctx, item.id, warehouseId),
    isSold: item.is_sold !== 0,
    isPurchased: item.is_purchased !== 0,
    saleBlock: { value: item.sale_block ?? 'none', source: 'Firma' as Source, reason: item.sale_block_reason ?? null },
    purchaseBlock: { ...field<string>(site?.purchase_block, 'none'), reason: site?.purchase_block_reason ?? null },
    allowNegative: field<string>(negativeOn && site?.allow_negative !== 'inherit' ? site?.allow_negative : null, 'inherit'),
    ...siteFieldsResolved(ctx, item.id, warehouseId, site),
  });
}

/**
 * US-D00.45: the non-money site fields resolved per field, each with its source: the warehouse row (`Lager`), else
 * the company's own value where one exists (`Firma`: rank 1 of `supplier_item_preference`, the item's reorder point,
 * the warehouse's default location), else null. Read only; §H-TENANT on every query.
 */
function siteFieldsResolved(ctx: WorkspaceContext, itemId: string, warehouseId: string | null, site: SiteRow | undefined) {
  const firma = <T>(value: T | null | undefined) => ({ value: value ?? null, source: 'Firma' as Source });
  const pick = <T>(siteValue: T | null | undefined, fallback: () => T | null) =>
    siteValue !== null && siteValue !== undefined ? { value: siteValue, source: 'Lager' as Source } : firma(fallback());
  const rankOne = () =>
    (
      ctx.store.db
        .prepare('SELECT supplier_contact_id AS id FROM supplier_item_preference WHERE workspace_id = ? AND item_id = ? ORDER BY rank, supplier_contact_id LIMIT 1')
        .get(ctx.workspaceId, itemId) as { id: string } | undefined
    )?.id ?? null;
  const reorderPoint = () =>
    (ctx.store.db.prepare('SELECT reorder_point_qty AS n FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as { n: number | null } | undefined)?.n ?? null;
  const warehouseBin = () => (warehouseId === null ? null : warehouseDefaultLocation(ctx, warehouseId));
  return {
    preferredSupplierId: pick(site?.preferred_supplier_id, rankOne),
    reorderPointQty: pick(site?.reorder_point_qty, reorderPoint),
    minOrderQty: pick(site?.min_order_qty, () => null),
    safetyStockQty: pick(site?.safety_stock_qty, () => null),
    leadTimeDays: pick(site?.lead_time_days, () => null),
    defaultLocationId: pick(site?.default_location_id, warehouseBin),
  };
}

/** Where an order for one warehouse is received: its default location (J00), else its first live one; null without any. §H-TENANT. */
export function warehouseReceivingLocation(ctx: WorkspaceContext, warehouseId: string): string | null {
  const row = ctx.store.db
    .prepare('SELECT id FROM stock_location WHERE workspace_id = ? AND warehouse_id = ? AND archived = 0 ORDER BY is_default_for_warehouse DESC, code, id LIMIT 1')
    .get(ctx.workspaceId, warehouseId) as { id: string } | undefined;
  return row?.id ?? null;
}

/** The default location of one warehouse (J00), or null. */
function warehouseDefaultLocation(ctx: WorkspaceContext, warehouseId: string): string | null {
  const row = ctx.store.db
    .prepare('SELECT id FROM stock_location WHERE workspace_id = ? AND warehouse_id = ? AND is_default_for_warehouse = 1 AND archived = 0 LIMIT 1')
    .get(ctx.workspaceId, warehouseId) as { id: string } | undefined;
  return row?.id ?? null;
}

// --- use-site: a line that names a warehouse takes that warehouse's values (US-D00.46) --------------------------

/**
 * The standard bin a NEW line of this item takes in a warehouse (use-site, US-D00.45 `default_location_id`): the
 * item's warehouse row names it while `items.site_records` is on and the bin is still a live location of that
 * warehouse; otherwise null and the caller keeps exactly what it did before (D278). `where` is a location or a
 * warehouse id: a location stands for the warehouse it belongs to. Read only; §H-TENANT.
 */
export function siteBinFor(ctx: WorkspaceContext, itemId: string | null | undefined, where: { locationId?: string | null; warehouseId?: string | null }): string | null {
  if (typeof itemId !== 'string' || itemId.length === 0 || !siteRecordsOn(ctx)) return null;
  const warehouseId = typeof where.warehouseId === 'string' && where.warehouseId.length > 0 ? where.warehouseId : warehouseOfLocation(ctx, where.locationId);
  const site = activeSiteRow(ctx, itemId, warehouseId);
  const bin = site?.default_location_id ?? null;
  if (bin === null) return null;
  const live = ctx.store.db
    .prepare('SELECT id FROM stock_location WHERE workspace_id = ? AND id = ? AND warehouse_id = ? AND archived = 0')
    .get(ctx.workspaceId, bin, warehouseId);
  return live === undefined ? null : bin;
}

/** The company's default warehouse (`warehouse.is_default`, J00), or null: the warehouse an unnamed line falls back to. */
export function companyDefaultWarehouse(ctx: WorkspaceContext): string | null {
  const row = ctx.store.db
    .prepare('SELECT id FROM warehouse WHERE workspace_id = ? AND is_default = 1 AND active = 1 LIMIT 1')
    .get(ctx.workspaceId) as { id: string } | undefined;
  return row?.id ?? null;
}
