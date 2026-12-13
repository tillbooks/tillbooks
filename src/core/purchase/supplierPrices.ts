/**
 * D02 US-D02.7: per-supplier item prices (append-only `valid_from` history) and the pure
 * `resolveSupplierPrice` read model that lets the D01 low-stock -> D02 reorder loop price a PO with no
 * human. Mirrors D00's price-list discipline row for row: append-only history, integer money, and NO
 * arithmetic in resolution (it selects a stored integer, so P2 holds trivially).
 *
 * D236 Einkauf (supplier slice) widens it, every addition off or neutral by default:
 *   - ek-price-breaks (`purchasing.price_breaks`, off): `minQty` on a row; with the setting on, the row
 *     with the highest `minQty` not above the line's quantity wins. Off, only base rows (no minimum) apply.
 *   - ek-price-valid-to (`purchasing.price_valid_to`, off): `validTo` on a row; with the setting on, a
 *     row whose end lies before the day no longer applies.
 *   - ek-price-preferred: the suppliers of an item in an order (`supplier_item_preference`), rank 1 first.
 *   - ek-price-shown / ek-price-item: `supplier_price_list` also answers the price valid today per
 *     supplier and item (`current`), in the item's supplier order.
 *   - ek-use-price-learn (`purchasing.learn_supplier_price`, off): `learnSupplierPricesFromPo`, the one
 *     function the PO send path calls.
 * `resolveSupplierPrice` keeps the meaning of every field it returned before (ek-price-currency is PO's);
 * the new facts are added fields.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { runTx, contactExists, readItemRow } from './poShared.js';
import { getSetting } from '../settings/settings.js';
import { resolveContactRef } from '../sales/contact.js';
import { purchaseUnitOf, isUnitRefusal } from './poW3.js';
import { bookToday } from '../time/day.js';

export interface SupplierPriceUpsertInput {
  supplierContactId?: string;
  itemId?: string;
  supplierSku?: string | null;
  priceRappen?: number;
  currency?: string;
  validFrom?: string;
  leadTimeDays?: number | null;
  /** D236 ek-price-breaks: the quantity from which this price applies (absent or 1 = every quantity). */
  minQty?: number | null;
  /** D236 ek-price-valid-to: the last day this price applies (absent = open). */
  validTo?: string | null;
  /** D236 ek-line-unit (purchasing.purchase_units): the price is per this purchase unit of `purchaseFactor` stock units. */
  purchaseUnit?: string | null;
  purchaseFactor?: number | null;
  idempotencyKey?: string;
}

/** Internal provenance of a price row (never a caller input of the public verbs). */
export type SupplierPriceSource = 'manual' | 'import' | 'learned' | 'migrated';

interface SupplierPriceRow {
  id: string;
  supplier_contact_id: string;
  item_id: string;
  supplier_sku: string | null;
  price_rappen: number;
  currency: string;
  valid_from: string;
  lead_time_days: number | null;
  min_qty: number | null;
  valid_to: string | null;
  source: string | null;
  created_at: string;
}

export interface ResolvedSupplierPrice {
  priceRappen: number;
  currency: string;
  source: 'supplier' | 'item_cost';
  leadTimeDays: number | null;
  /** D236: the price row that won (null on the item-cost fallback). */
  priceId?: string | null;
  /** D236 ek-price-form: the supplier's own article number on the winning row. */
  supplierSku?: string | null;
  /** D236 ek-price-breaks: the minimum quantity of the winning row (1 when none). */
  minQty?: number;
  /** D236 ek-price-valid-to: the end day of the winning row (null = open). */
  validTo?: string | null;
  validFrom?: string | null;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The day a resolution is asked for (the clock's today when absent). */
function dayOf(ctx: WorkspaceContext, at: string | undefined): string {
  return typeof at === 'string' && at.length > 0 ? at.slice(0, 10) : bookToday(ctx);
}

/** The winning supplier row at `day` for `qty` (null = no row), under the workspace's two settings. */
function winningRow(ctx: WorkspaceContext, supplierContactId: string, itemId: string, day: string, qty: number | undefined): SupplierPriceRow | undefined {
  const breaks = getSetting<string>(ctx, 'purchasing.price_breaks') === 'on';
  const ends = getSetting<string>(ctx, 'purchasing.price_valid_to') === 'on';
  const maxQty = breaks && typeof qty === 'number' && Number.isFinite(qty) && qty > 1 ? qty : 1;
  return ctx.store.db
    .prepare(
      `SELECT * FROM supplier_item_price
        WHERE workspace_id = ? AND supplier_contact_id = ? AND item_id = ? AND valid_from <= ?
          AND COALESCE(min_qty, 1) <= ?
          ${ends ? 'AND (valid_to IS NULL OR valid_to >= ?)' : ''}
        ORDER BY ${breaks ? 'COALESCE(min_qty, 1) DESC,' : ''} valid_from DESC, created_at DESC, id DESC
        LIMIT 1`,
    )
    .get(ctx.workspaceId, supplierContactId, itemId, day, maxQty, ...(ends ? [day] : [])) as SupplierPriceRow | undefined;
}

/**
 * The read model (P5), no write twin. The latest `valid_from <= at` supplier row wins; absent one,
 * the D00 item's `cost_price_minor` is the fallback (`source:'item_cost'`), so an active item never
 * resolves to "not found" and the agent reorder loop cannot stall on pricing. Returns null ONLY when
 * the item itself does not exist (a reference error the caller reports). `qty` matters only with
 * `purchasing.price_breaks` on.
 */
export function resolveSupplierPrice(
  ctx: WorkspaceContext,
  input: { supplierContactId: string; itemId: string; at?: string; qty?: number },
): ResolvedSupplierPrice | null {
  const item = readItemRow(ctx, input.itemId);
  if (item === undefined) return null;
  const at = dayOf(ctx, input.at);
  const row = winningRow(ctx, input.supplierContactId, input.itemId, at, input.qty);
  if (row !== undefined) {
    return {
      priceRappen: row.price_rappen,
      currency: row.currency,
      source: 'supplier',
      leadTimeDays: row.lead_time_days,
      priceId: row.id,
      supplierSku: row.supplier_sku,
      minQty: row.min_qty ?? 1,
      validTo: row.valid_to,
      validFrom: row.valid_from,
    };
  }
  return { priceRappen: item.cost_price_minor ?? 0, currency: 'CHF', source: 'item_cost', leadTimeDays: null, priceId: null, supplierSku: null, minQty: 1, validTo: null, validFrom: null };
}

/** Validate an upsert input; null when it is sound. Shared by the verb, the import and the learner. */
export function supplierPriceProblem(ctx: WorkspaceContext, input: SupplierPriceUpsertInput): Result | null {
  if (!contactExists(ctx, input.supplierContactId)) return err('invalid_reference', { supplierContactId: input.supplierContactId });
  if (readItemRow(ctx, input.itemId) === undefined) return err('invalid_reference', { itemId: input.itemId });
  if (typeof input.priceRappen !== 'number' || !Number.isInteger(input.priceRappen) || input.priceRappen < 0) {
    return err('invalid_input', { field: 'priceRappen' });
  }
  if (typeof input.validFrom !== 'string' || !ISO_DAY.test(input.validFrom.slice(0, 10))) {
    return err('invalid_input', { field: 'validFrom' });
  }
  if (input.leadTimeDays !== undefined && input.leadTimeDays !== null && (!Number.isInteger(input.leadTimeDays) || input.leadTimeDays < 0)) {
    return err('invalid_input', { field: 'leadTimeDays' });
  }
  if (input.currency !== undefined && (typeof input.currency !== 'string' || !/^[A-Z]{3}$/.test(input.currency))) {
    return err('invalid_input', { field: 'currency' });
  }
  if (input.minQty !== undefined && input.minQty !== null) {
    if (!Number.isInteger(input.minQty) || input.minQty < 1) return err('invalid_input', { field: 'minQty' });
    if (input.minQty > 1 && getSetting<string>(ctx, 'purchasing.price_breaks') !== 'on') {
      return err('price_breaks_off', { setting: 'purchasing.price_breaks' });
    }
  }
  if (input.validTo !== undefined && input.validTo !== null && input.validTo !== '') {
    if (typeof input.validTo !== 'string' || !ISO_DAY.test(input.validTo.slice(0, 10))) return err('invalid_input', { field: 'validTo' });
    if (getSetting<string>(ctx, 'purchasing.price_valid_to') !== 'on') return err('price_valid_to_off', { setting: 'purchasing.price_valid_to' });
    if (input.validTo.slice(0, 10) < input.validFrom.slice(0, 10)) return err('invalid_input', { field: 'validTo', reason: 'before_valid_from' });
  }
  if (input.supplierSku !== undefined && input.supplierSku !== null && (typeof input.supplierSku !== 'string' || input.supplierSku.length > 64)) {
    return err('invalid_input', { field: 'supplierSku' });
  }
  return null;
}

/** Append ONE price row (no checks, no transaction): the writer the verb, the import and the learner share. */
export function insertSupplierPrice(
  ctx: WorkspaceContext,
  input: SupplierPriceUpsertInput,
  source: SupplierPriceSource,
  importRef: string | null = null,
): Record<string, unknown> {
  const id = ctx.ids.next('supprice');
  const supplierSku = typeof input.supplierSku === 'string' && input.supplierSku.trim().length > 0 ? input.supplierSku.trim() : null;
  const minQty = typeof input.minQty === 'number' && input.minQty > 1 ? input.minQty : null;
  const validTo = typeof input.validTo === 'string' && input.validTo.length > 0 ? input.validTo.slice(0, 10) : null;
  const validFrom = (input.validFrom as string).slice(0, 10);
  const currency = input.currency ?? 'CHF';
  ctx.store.db
    .prepare(
      `INSERT INTO supplier_item_price
         (id, workspace_id, supplier_contact_id, item_id, supplier_sku, price_rappen, currency, valid_from, lead_time_days,
          min_qty, valid_to, source, import_ref, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ctx.workspaceId,
      input.supplierContactId,
      input.itemId,
      supplierSku,
      input.priceRappen,
      currency,
      validFrom,
      input.leadTimeDays ?? null,
      minQty,
      validTo,
      source === 'manual' ? null : source,
      importRef,
      ctx.clock.now(),
    );
  return {
    id,
    supplierContactId: input.supplierContactId,
    itemId: input.itemId,
    supplierSku,
    priceRappen: input.priceRappen,
    currency,
    validFrom,
    leadTimeDays: input.leadTimeDays ?? null,
    minQty: minQty ?? 1,
    validTo,
    source,
  };
}

/** Upsert (really append) a supplier price row. Append-only history: a new `valid_from` is a new row. */
export function supplierPriceUpsert(ctx: WorkspaceContext, input: SupplierPriceUpsertInput): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  const problem = supplierPriceProblem(ctx, input);
  if (problem !== null) return problem;
  const unit = purchaseUnitOf(ctx, input.purchaseUnit, input.purchaseFactor, 1);
  if (isUnitRefusal(unit)) return unit;
  return runTx(ctx, 'supplier_price_upsert', input.idempotencyKey, () => {
    const price = insertSupplierPrice(ctx, input, 'manual');
    if (unit.factor !== null) {
      ctx.store.db
        .prepare('UPDATE supplier_item_price SET purchase_unit = ?, purchase_factor = ? WHERE workspace_id = ? AND id = ?')
        .run(unit.unit, unit.factor, ctx.workspaceId, price.id);
    }
    return ok({ price: { ...price, purchaseUnit: unit.unit, purchaseFactor: unit.factor } });
  });
}

/** The item's supplier order (ek-price-preferred), rank 1 first. §H-TENANT. */
export function supplierRanking(ctx: WorkspaceContext, itemId: string): { supplierContactId: string; rank: number }[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT supplier_contact_id AS supplierContactId, rank FROM supplier_item_preference
        WHERE workspace_id = ? AND item_id = ? ORDER BY rank, supplier_contact_id`,
    )
    .all(ctx.workspaceId, itemId) as { supplierContactId: string; rank: number }[];
  // A merged-away supplier reads as its survivor (resolve on read), once, at its best rank.
  const seen = new Set<string>();
  const out: { supplierContactId: string; rank: number }[] = [];
  for (const r of rows) {
    const id = resolveContactRef(ctx, r.supplierContactId)?.id ?? r.supplierContactId;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ supplierContactId: id, rank: out.length + 1 });
  }
  return out;
}

/**
 * The supplier a reorder uses for `itemId` (ek-price-preferred, read by ek-need-list): rank 1 when a
 * ranking exists, else the supplier of the most recent price row, else null.
 */
export function preferredSupplierFor(ctx: WorkspaceContext, itemId: string): string | null {
  const ranked = supplierRanking(ctx, itemId)[0];
  if (ranked !== undefined) return ranked.supplierContactId;
  const latest = ctx.store.db
    .prepare(
      `SELECT supplier_contact_id AS id FROM supplier_item_price
        WHERE workspace_id = ? AND item_id = ? ORDER BY valid_from DESC, created_at DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, itemId) as { id: string } | undefined;
  return latest?.id ?? null;
}

/**
 * ek-price-preferred: set the order of the suppliers of one item. `supplierContactIds` is the whole
 * order, first = rank 1; the ranking is replaced as a whole (an empty list clears it). Every id must be
 * a contact of this workspace, and no id may repeat.
 */
export function supplierPriceRankSet(
  ctx: WorkspaceContext,
  input: { itemId?: string; supplierContactIds?: unknown; idempotencyKey?: string },
): Result {
  const capable = ctx.capabilities.assert('manage_master_data');
  if (!capable.ok) return capable;
  if (readItemRow(ctx, input.itemId) === undefined) return err('invalid_reference', { itemId: input.itemId });
  if (!Array.isArray(input.supplierContactIds) || input.supplierContactIds.some((s) => typeof s !== 'string' || s.length === 0)) {
    return err('invalid_input', { field: 'supplierContactIds' });
  }
  const ids = input.supplierContactIds as string[];
  if (new Set(ids).size !== ids.length) return err('invalid_input', { field: 'supplierContactIds', reason: 'repeated' });
  for (const id of ids) if (!contactExists(ctx, id)) return err('invalid_reference', { supplierContactId: id });
  const itemId = input.itemId as string;
  return runTx(ctx, 'supplier_price_rank_set', input.idempotencyKey, () => {
    ctx.store.db.prepare('DELETE FROM supplier_item_preference WHERE workspace_id = ? AND item_id = ?').run(ctx.workspaceId, itemId);
    const ins = ctx.store.db.prepare(
      'INSERT INTO supplier_item_preference (workspace_id, item_id, supplier_contact_id, rank, updated_at) VALUES (?, ?, ?, ?, ?)',
    );
    ids.forEach((id, i) => ins.run(ctx.workspaceId, itemId, id, i + 1, ctx.clock.now()));
    return ok({ itemId, ranking: supplierRanking(ctx, itemId) });
  });
}

function mapRow(r: SupplierPriceRow, rank: number | null) {
  return {
    id: r.id,
    supplierContactId: r.supplier_contact_id,
    itemId: r.item_id,
    supplierSku: r.supplier_sku,
    priceRappen: r.price_rappen,
    currency: r.currency,
    validFrom: r.valid_from,
    leadTimeDays: r.lead_time_days,
    minQty: r.min_qty ?? 1,
    validTo: r.valid_to,
    source: (r.source ?? 'manual') as SupplierPriceSource,
    rank,
  };
}

/**
 * The read (P5): the price history for a supplier/item filter, plus the resolved effective price when
 * both are given, plus (D236 ek-price-shown, ek-price-item) `current`: the ONE price valid at `at` (today
 * by default) for each supplier and item pair in the filter, ordered by the item's supplier ranking.
 */
export function supplierPriceList(
  ctx: WorkspaceContext,
  input: { supplierContactId?: string; itemId?: string; at?: string },
): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;

  const clauses: string[] = ['workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (typeof input.supplierContactId === 'string' && input.supplierContactId.length > 0) {
    clauses.push('supplier_contact_id = ?');
    params.push(input.supplierContactId);
  }
  if (typeof input.itemId === 'string' && input.itemId.length > 0) {
    clauses.push('item_id = ?');
    params.push(input.itemId);
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM supplier_item_price WHERE ${clauses.join(' AND ')} ORDER BY supplier_contact_id, item_id, valid_from DESC, created_at DESC`)
    .all(...params) as SupplierPriceRow[];

  const rankOf = new Map<string, number>();
  for (const p of ctx.store.db
    .prepare('SELECT item_id AS itemId, supplier_contact_id AS supplierId, rank FROM supplier_item_preference WHERE workspace_id = ?')
    .all(ctx.workspaceId) as { itemId: string; supplierId: string; rank: number }[]) {
    // Resolve on read (a merged-away supplier is its survivor); the better rank wins.
    const survivor = resolveContactRef(ctx, p.supplierId)?.id ?? p.supplierId;
    const k = `${survivor}\u0000${p.itemId}`;
    const had = rankOf.get(k);
    if (had === undefined || p.rank < had) rankOf.set(k, p.rank);
  }
  const rankFor = (supplierId: string, itemId: string) => rankOf.get(`${supplierId}\u0000${itemId}`) ?? null;

  const prices = rows.map((r) => mapRow(r, rankFor(r.supplier_contact_id, r.item_id)));

  // When BOTH a supplier and an item are named, the caller (or the agent reorder loop) wants the ONE
  // effective price at `at`, including the item_cost fallback, so the resolver rides the read.
  const resolved =
    typeof input.supplierContactId === 'string' && input.supplierContactId.length > 0 && typeof input.itemId === 'string' && input.itemId.length > 0
      ? resolveSupplierPrice(ctx, { supplierContactId: input.supplierContactId, itemId: input.itemId, ...(input.at !== undefined ? { at: input.at } : {}) })
      : null;

  // D236 ek-price-shown: today's valid base price (quantity 1) per pair, the winner of the same resolver.
  const day = dayOf(ctx, input.at);
  const pairs = new Map<string, { supplierId: string; itemId: string }>();
  for (const r of rows) pairs.set(`${r.supplier_contact_id}\u0000${r.item_id}`, { supplierId: r.supplier_contact_id, itemId: r.item_id });
  const current: ReturnType<typeof mapRow>[] = [];
  for (const { supplierId, itemId } of pairs.values()) {
    const win = winningRow(ctx, supplierId, itemId, day, 1);
    if (win !== undefined) current.push(mapRow(win, rankFor(supplierId, itemId)));
  }
  current.sort((a, b) => {
    if (a.itemId !== b.itemId) return a.itemId.localeCompare(b.itemId);
    const ra = a.rank ?? Number.MAX_SAFE_INTEGER;
    const rb = b.rank ?? Number.MAX_SAFE_INTEGER;
    return ra - rb || a.priceRappen - b.priceRappen || a.supplierContactId.localeCompare(b.supplierContactId);
  });

  return ok({ prices, resolved, current, at: day });
}

/**
 * D236 ek-use-price-learn (`purchasing.learn_supplier_price`, off by default): the ONE function the PO
 * send path calls, inside its own transaction, after the order is sent. With `on_send`, every item line
 * whose unit price differs from the supplier price valid on the order day adds one new supplier price row
 * (the line's price, the order's currency, valid from the order day, `source:'learned'`). Lines whose
 * price already matches add nothing, so a repeated send learns nothing twice. Returns the rows it added.
 * Writes nothing with the setting off. §H-TENANT: the PO and its lines are read in this workspace only.
 */
export function learnSupplierPricesFromPo(ctx: WorkspaceContext, poId: string): { learned: Record<string, unknown>[] } {
  if (getSetting<string>(ctx, 'purchasing.learn_supplier_price') !== 'on_send') return { learned: [] };
  const po = ctx.store.db
    .prepare('SELECT id, supplier_contact_id, currency FROM purchase_order WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, poId) as { id: string; supplier_contact_id: string; currency: string } | undefined;
  if (po === undefined) return { learned: [] };
  // The send day is today: the PO send path calls this inside its own transaction.
  const day = bookToday(ctx);
  const lines = ctx.store.db
    .prepare('SELECT item_id, unit_price_rappen, qty FROM po_line WHERE workspace_id = ? AND po_id = ? AND item_id IS NOT NULL ORDER BY id')
    .all(ctx.workspaceId, poId) as { item_id: string; unit_price_rappen: number; qty: number }[];
  const learned: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const l of lines) {
    if (seen.has(l.item_id)) continue;
    seen.add(l.item_id);
    const win = winningRow(ctx, po.supplier_contact_id, l.item_id, day, 1);
    if (win !== undefined && win.price_rappen === l.unit_price_rappen && win.currency === po.currency) continue;
    learned.push(
      insertSupplierPrice(
        ctx,
        {
          supplierContactId: po.supplier_contact_id,
          itemId: l.item_id,
          priceRappen: l.unit_price_rappen,
          currency: po.currency,
          validFrom: day,
          leadTimeDays: win?.lead_time_days ?? null,
          supplierSku: win?.supplier_sku ?? null,
        },
        'learned',
        `po:${po.id}`,
      ),
    );
  }
  return { learned };
}
