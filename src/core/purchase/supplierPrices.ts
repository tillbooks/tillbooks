/**
 * D02 US-D02.7: per-supplier item prices (append-only `valid_from` history) and the pure
 * `resolveSupplierPrice` read model that lets the D01 low-stock -> D02 reorder loop price a PO with no
 * human. Mirrors D00's price-list discipline row for row: append-only history, integer money, and NO
 * arithmetic in resolution (it selects a stored integer, so P2 holds trivially).
 *
 * D236 Einkauf (supplier slice) widens it, every addition off or neutral by default:
 *   - ek-price-breaks (`purchasing.price_breaks`, off): `minQty` on a row; with the setting on, the row
 *     with the highest `minQty` not above the line's quantity wins. Off, only base rows (no minimum) apply.
 *     `minQty` counts in the unit of its own row (from 2 Karton of 12 on is from 24 pieces on).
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
import { factorOf, microPerMainUnit, needInOrderUnit, perOrderUnit, priceOf, samePrice, valueAt } from './orderUnit.js';
import type { MainUnitPrice, NeedOnOrder } from './orderUnit.js';
import { itemCostPrice } from './itemCost.js';
import { priceStatementsOf, priceOfStatement, samePriceOnOrder, standingWord, standingWordsOfItem, statementView, wordsOfPersons } from './priceStatement.js';
import type { PriceOnOrder, PriceStatementRow } from './priceStatement.js';
import { lineMoneyOf, MICRO_PER_RAPPEN, MILLI, priceIsUnknown } from './poLineMath.js';
import type { PoLineRow } from './poShared.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { bookDayOf, bookToday, isCalendarDay } from '../time/day.js';
import { valueChanged } from '../sales/itemExpected.js';
import { nextDay } from '../sales/priceSteps.js';
import { normalizeText } from '../text/normalize.js';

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
  /** ek-line-unit: the price is per this unit of `purchase_factor` main units; null: per main unit. */
  purchase_unit: string | null;
  purchase_factor: number | null;
  /** The word a learned row was learned from; null on every other row and on one learned before it was kept. */
  statement_id: string | null;
}

export interface ResolvedSupplierPrice {
  /** The price as the row states it: per `purchaseUnit` when it has one, else per main unit. Null: nobody has a price. */
  priceRappen: number | null;
  currency: string;
  source: 'supplier' | 'item_cost' | 'unknown';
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
  /** ek-line-unit: the unit `priceRappen` is for and how many main units it is; null: the main unit. */
  purchaseUnit: string | null;
  purchaseFactor: number | null;
  /** The same price as the exact ratio it is, in the main unit: never multiply `priceRappen` by a need. Null: not known. */
  price: MainUnitPrice | null;
}


/** The day a resolution is asked for (the clock's today when absent). */
function dayOf(ctx: WorkspaceContext, at: string | undefined): string {
  return typeof at === 'string' && at.length > 0 ? at.slice(0, 10) : bookToday(ctx);
}

/** How many main units a price starts at: its smallest quantity in the unit it is for. The SQL of `winningRow` says the same. */
const startsAt = (r: SupplierPriceRow): number => ((r.min_qty ?? 1) > 1 ? (r.min_qty as number) * Math.max(r.purchase_factor ?? 1, 1) : 1);

/**
 * The winning supplier row at `day` for `mainQty` main units (undefined: the base price), under the workspace's two
 * settings. THE one reader of the price rows for a price that is ordered at.
 */
function winningRow(ctx: WorkspaceContext, supplierContactId: string, itemId: string, day: string, mainQty: number | undefined, breaks = getSetting<string>(ctx, 'purchasing.price_breaks') === 'on'): SupplierPriceRow | undefined {
  const ends = getSetting<string>(ctx, 'purchasing.price_valid_to') === 'on';
  const from = '(CASE WHEN COALESCE(min_qty, 1) > 1 THEN min_qty * MAX(COALESCE(purchase_factor, 1), 1) ELSE 1 END)';
  const reached = breaks && typeof mainQty === 'number' && Number.isFinite(mainQty) && mainQty > 1 ? mainQty : 1;
  return ctx.store.db
    .prepare(
      `SELECT * FROM supplier_item_price
        WHERE workspace_id = ? AND supplier_contact_id = ? AND item_id = ? AND valid_from <= ?
          AND ${from} <= ?
          ${ends ? 'AND (valid_to IS NULL OR valid_to >= ?)' : ''}
        ORDER BY ${breaks ? `${from} DESC,` : ''} valid_from DESC, created_at DESC, id DESC
        LIMIT 1`,
    )
    .get(ctx.workspaceId, supplierContactId, itemId, day, reached, ...(ends ? [day] : [])) as SupplierPriceRow | undefined;
}

/** The day after a last day. An older row can hold one that is no day (2026-12-99): days are compared as text, so a text just above it stands for it. */
const dayAfter = (last: string): string => (isCalendarDay(last) ? nextDay(last) : `${last}~`);

/**
 * How many prices per a purchase unit (1 carton = 12) of an item can still win, today or on a later day: they hold the main unit
 * (`mainUnitGuard.ts`). Asked of `winningRow` itself, on every day the answer can change (a first day, the day after a last one)
 * and at every quantity a price starts at. Quantity prices count also while `purchasing.price_breaks` is off: switched on, they win.
 */
export function sizedSupplierPrices(ctx: WorkspaceContext, itemId: string): number {
  const rows = ctx.store.db.prepare('SELECT * FROM supplier_item_price WHERE workspace_id = ? AND item_id = ?').all(ctx.workspaceId, itemId) as SupplierPriceRow[];
  if (!rows.some((r) => r.purchase_unit !== null)) return 0;
  const today = bookToday(ctx);
  const found = new Set<string>();
  for (const supplier of new Set(rows.map((r) => r.supplier_contact_id))) {
    const own = rows.filter((r) => r.supplier_contact_id === supplier);
    if (!own.some((r) => r.purchase_unit !== null)) continue;
    const days = new Set([today, ...own.map((r) => r.valid_from), ...own.flatMap((r) => (r.valid_to === null ? [] : [dayAfter(r.valid_to)]))].filter((d) => d >= today));
    for (const day of days) {
      for (const quantity of new Set([1, ...own.map(startsAt)])) {
        const row = winningRow(ctx, supplier, itemId, day, quantity, true);
        if (row !== undefined && row.purchase_unit !== null) found.add(row.id);
      }
    }
  }
  return found.size;
}

/**
 * D00 US-D00.37: the pack each supplier sells an item in, for the packs named like one of `units`, on a day: of the prices an
 * order would take that day (`winningRow`, at every quantity a price starts at), so a pack that a newer price replaced is
 * not named. The pack has a size of its own (`purchase_factor`) and never follows the item's unit. No price: only the size
 * and since when.
 */
export function supplierPacksOf(ctx: WorkspaceContext, itemId: string, units: readonly string[], day: string): { supplierContactId: string; supplierName: string | null; unit: string; factor: number; validFrom: string }[] {
  if (getSetting<boolean>(ctx, 'purchasing.purchase_units') !== true) return [];
  const rows = ctx.store.db
    .prepare('SELECT * FROM supplier_item_price WHERE workspace_id = ? AND item_id = ? AND valid_from <= ?')
    .all(ctx.workspaceId, itemId, day) as SupplierPriceRow[];
  const nameOf = ctx.store.db.prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?').pluck();
  const asked = new Map(units.map((u) => [normalizeText(u, 'NFC'), u]));
  const packs = new Map<string, { supplierContactId: string; supplierName: string | null; unit: string; factor: number; validFrom: string }>();
  for (const supplier of new Set(rows.filter((r) => r.purchase_unit !== null).map((r) => r.supplier_contact_id))) {
    for (const quantity of new Set([1, ...rows.filter((r) => r.supplier_contact_id === supplier).map(startsAt)])) {
      const row = winningRow(ctx, supplier, itemId, day, quantity);
      const unit = asked.get(normalizeText(row?.purchase_unit ?? '', 'NFC'));
      if (row === undefined || unit === undefined) continue;
      const factor = factorOf(row.purchase_factor);
      const key = JSON.stringify([supplier, unit, factor]);
      const known = packs.get(key);
      if (known === undefined || row.valid_from < known.validFrom) {
        packs.set(key, { supplierContactId: supplier, supplierName: (nameOf.get(ctx.workspaceId, supplier) as string | undefined) ?? null, unit, factor, validFrom: row.valid_from });
      }
    }
  }
  return [...packs.values()].sort((a, b) => (a.supplierName ?? '').localeCompare(b.supplierName ?? '') || (a.supplierContactId < b.supplierContactId ? -1 : a.supplierContactId > b.supplierContactId ? 1 : a.factor - b.factor));
}

/**
 * D352 (buy-step): the supplier's prices from a larger quantity than `mainMilli` on, nearest first, each the row
 * `winningRow` would pick at that quantity. Empty without `purchasing.price_breaks`.
 */
export function nextPriceSteps(
  ctx: WorkspaceContext,
  input: { supplierContactId: string; itemId: string; day: string; mainMilli: number },
): { fromMilli: number; price: MainUnitPrice; currency: string }[] {
  if (getSetting<string>(ctx, 'purchasing.price_breaks') !== 'on') return [];
  const from = 'min_qty * MAX(COALESCE(purchase_factor, 1), 1)';
  const steps = ctx.store.db
    .prepare(
      `SELECT DISTINCT ${from} AS reached FROM supplier_item_price
        WHERE workspace_id = ? AND supplier_contact_id = ? AND item_id = ? AND valid_from <= ? AND min_qty > 1 AND ${from} * ${MILLI} > ?
        ORDER BY reached`,
    )
    .all(ctx.workspaceId, input.supplierContactId, input.itemId, input.day, input.mainMilli) as { reached: number }[];
  return steps.flatMap(({ reached }) => {
    const row = winningRow(ctx, input.supplierContactId, input.itemId, input.day, reached);
    // A row that has ended leaves a smaller step to win: that is no step of its own.
    if (row === undefined || (row.min_qty ?? 1) * factorOf(row.purchase_factor) !== reached) return [];
    return [{ fromMilli: reached * MILLI, price: priceOf(row.price_rappen, factorOf(row.purchase_factor) * MILLI), currency: row.currency }];
  });
}

/**
 * The read model (P5), no write twin. The latest `valid_from <= at` supplier row wins; absent one,
 * the D00 item's `cost_price_minor` is the fallback (`source:'item_cost'`), also without a supplier. An item
 * without a cost has no price at all (`source:'unknown'`, price null): not known, never 0.00. Returns null ONLY when
 * the item itself does not exist (a reference error the caller reports). `qty` (in main units) matters only
 * with `purchasing.price_breaks` on.
 */
export function resolveSupplierPrice(
  ctx: WorkspaceContext,
  input: { supplierContactId: string | null; itemId: string; at?: string; qty?: number },
): ResolvedSupplierPrice | null {
  const item = readItemRow(ctx, input.itemId);
  if (item === undefined) return null;
  const at = dayOf(ctx, input.at);
  const row = input.supplierContactId === null ? undefined : winningRow(ctx, input.supplierContactId, input.itemId, at, input.qty);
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
      ...unitOf(row),
      price: priceOf(row.price_rappen, factorOf(row.purchase_factor) * MILLI),
    };
  }
  const cost = item.cost_price_minor === null ? null : itemCostPrice(item);
  return { priceRappen: item.cost_price_minor, currency: baseCurrencyOf(ctx), source: cost === null ? 'unknown' : 'item_cost', leadTimeDays: null, priceId: null, supplierSku: null, minQty: 1, validTo: null, validFrom: null, purchaseUnit: null, purchaseFactor: null, price: cost };
}

/** What a need in the main unit becomes at a supplier, and what that costs. */
export interface SupplierOffer {
  need: NeedOnOrder;
  hit: ResolvedSupplierPrice;
  /** The value of what is ordered in `hit.currency`, rounded once. Null: nobody has a price. */
  valueRappen: number | null;
  /** The rows it was read from: the one that gave the unit and the one that gave the price (none: the item's cost). */
  priceIds: string[];
}

/**
 * THE one answer to "what do we order for this need, and at what price": the unit is the one of the price the need wins,
 * the price the one the ORDERED quantity wins (20 pieces are 2 Karton of 12, so the price from 2 Karton on applies). An
 * order line written with `need.line` is filled with exactly this price (`priceOnLine`), so a list, its draft and the
 * draft's answer agree. Null only for an unknown item.
 */
export function offerForNeed(ctx: WorkspaceContext, input: { supplierContactId: string | null; itemId: string; needMilli: number; at?: string; wholeMain?: boolean }): SupplierOffer | null {
  const { needMilli, wholeMain, ...of } = input;
  const first = resolveSupplierPrice(ctx, { ...of, qty: needMilli / MILLI });
  if (first === null) return null;
  const need = needInOrderUnit(ctx, { needMilli, unit: { unit: first.purchaseUnit, factor: first.purchaseFactor }, ...(wholeMain === undefined ? {} : { wholeMain }) });
  const hit = resolveSupplierPrice(ctx, { ...of, qty: need.orderMilli / MILLI }) ?? first;
  // Pieces beside a price per Karton say that they are pieces, so the order never takes the carton for them.
  if (need.purchaseFactor === null && hit.purchaseFactor !== null) need.line.purchaseFactor = 1;
  const priceIds = [...new Set([first.priceId, hit.priceId])].filter((id): id is string => id !== null);
  return { need, hit, valueRappen: hit.price === null ? null : valueAt(hit.price, need.orderMilli), priceIds };
}

/**
 * The price of a line as a person or a draft states it: `factor` is the line's own purchase factor, or null when the line
 * names no unit. Such a line takes the unit of the price it wins (with `purchasing.purchase_units` on), and then the
 * price of the quantity that makes. Null only for an unknown item.
 */
export function priceOnLine(
  ctx: WorkspaceContext,
  input: { supplierContactId: string; itemId: string; at?: string; qtyMilli: number; factor: number | null },
): { hit: ResolvedSupplierPrice; purchaseUnit: string | null; purchaseFactor: number | null } | null {
  const { qtyMilli, factor, ...of } = input;
  const at = (f: number) => resolveSupplierPrice(ctx, { ...of, qty: (qtyMilli * f) / MILLI });
  const hit = at(factorOf(factor));
  if (hit === null) return null;
  if (factor !== null || hit.purchaseFactor === null || getSetting<boolean>(ctx, 'purchasing.purchase_units') !== true) return { hit, purchaseUnit: null, purchaseFactor: null };
  return { hit: at(hit.purchaseFactor) ?? hit, purchaseUnit: hit.purchaseUnit, purchaseFactor: hit.purchaseFactor };
}

/** The purchase unit of a price row, both members or neither (a factor of 1 is the main unit). */
function unitOf(row: { purchase_unit: string | null; purchase_factor: number | null }): { purchaseUnit: string | null; purchaseFactor: number | null } {
  return factorOf(row.purchase_factor) > 1 ? { purchaseUnit: row.purchase_unit, purchaseFactor: row.purchase_factor } : { purchaseUnit: null, purchaseFactor: null };
}

/** Validate an upsert input; null when it is sound. Shared by the verb, the import and the learner. */
export function supplierPriceProblem(ctx: WorkspaceContext, input: SupplierPriceUpsertInput): Result | null {
  if (!contactExists(ctx, input.supplierContactId)) return err('invalid_reference', { supplierContactId: input.supplierContactId });
  if (readItemRow(ctx, input.itemId) === undefined) return err('invalid_reference', { itemId: input.itemId });
  if (typeof input.priceRappen !== 'number' || !Number.isInteger(input.priceRappen) || input.priceRappen < 0) {
    return err('invalid_input', { field: 'priceRappen' });
  }
  if (typeof input.validFrom !== 'string' || !isCalendarDay(input.validFrom.slice(0, 10))) {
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
    if (typeof input.validTo !== 'string' || !isCalendarDay(input.validTo.slice(0, 10))) return err('invalid_input', { field: 'validTo' });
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
  statementId: string | null = null,
): Record<string, unknown> {
  const id = ctx.ids.next('supprice');
  const supplierSku = typeof input.supplierSku === 'string' && input.supplierSku.trim().length > 0 ? input.supplierSku.trim() : null;
  const minQty = typeof input.minQty === 'number' && input.minQty > 1 ? input.minQty : null;
  const validTo = typeof input.validTo === 'string' && input.validTo.length > 0 ? input.validTo.slice(0, 10) : null;
  const validFrom = (input.validFrom as string).slice(0, 10);
  const currency = input.currency ?? 'CHF';
  // A price is stored WITH its unit in the one INSERT: a row never stands, even inside a transaction, as a carton price
  // that says it is a piece price.
  const purchaseFactor = typeof input.purchaseFactor === 'number' ? input.purchaseFactor : null;
  const purchaseUnit = purchaseFactor !== null && typeof input.purchaseUnit === 'string' ? input.purchaseUnit.trim() || null : null;
  ctx.store.db
    .prepare(
      `INSERT INTO supplier_item_price
         (id, workspace_id, supplier_contact_id, item_id, supplier_sku, price_rappen, currency, valid_from, lead_time_days,
          min_qty, valid_to, source, import_ref, created_at, purchase_unit, purchase_factor, statement_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      purchaseUnit,
      purchaseFactor,
      statementId,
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
    purchaseUnit,
    purchaseFactor,
  };
}

/** An order of suppliers as it is read: a merged one is the one it became, once, at its best place. */
function survivors(ctx: WorkspaceContext, ids: readonly string[]): string[] {
  return [...new Set(ids.map((id) => resolveContactRef(ctx, id)?.id ?? id))];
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
 * ranking exists, else the supplier of the most recent price row that is valid today (a price from next year on, or an
 * ended one, orders nothing today), else of the most recent one, else null.
 */
export function preferredSupplierFor(ctx: WorkspaceContext, itemId: string): string | null {
  const ranked = supplierRanking(ctx, itemId)[0];
  if (ranked !== undefined) return ranked.supplierContactId;
  const day = bookToday(ctx);
  const ends = getSetting<string>(ctx, 'purchasing.price_valid_to') === 'on';
  const latest = ctx.store.db
    .prepare(
      `SELECT supplier_contact_id AS id FROM supplier_item_price
        WHERE workspace_id = ? AND item_id = ?
        ORDER BY (valid_from <= ?${ends ? ' AND (valid_to IS NULL OR valid_to >= ?)' : ''}) DESC, valid_from DESC, created_at DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, itemId, day, ...(ends ? [day] : [])) as { id: string } | undefined;
  return latest?.id ?? null;
}

/**
 * ek-price-preferred: set the order of the suppliers of one item. `supplierContactIds` is the whole
 * order, first = rank 1; the ranking is replaced as a whole (an empty list clears it). Every id must be
 * a contact of this workspace, and no id may repeat.
 *
 * US-D00.72: `expected` is the whole order the caller saw (empty: none). Another order that stands now, and is not the
 * one this write leaves, refuses it `value_changed` with that order, read under the lock of the write. A merged supplier
 * counts as the one it became, as the order is read.
 */
export function supplierPriceRankSet(
  ctx: WorkspaceContext,
  input: { itemId?: string; supplierContactIds?: unknown; expected?: unknown; idempotencyKey?: string },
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
  const saw = input.expected;
  if (saw !== undefined && (!Array.isArray(saw) || saw.some((s) => typeof s !== 'string' || s.length === 0))) {
    return err('invalid_input', { field: 'expected', reason: 'the supplier ids you saw, in their order; an empty list for none' });
  }
  return runTx(ctx, 'supplier_price_rank_set', input.idempotencyKey, () => {
    if (saw !== undefined) {
      const now = supplierRanking(ctx, itemId).map((r) => r.supplierContactId);
      const stands = (order: readonly string[]): boolean => JSON.stringify(survivors(ctx, order)) === JSON.stringify(now);
      if (!stands(saw as string[]) && !stands(ids)) return valueChanged({ itemId }, [{ field: 'supplierContactIds', expected: saw, now }]);
    }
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
    // ek-line-unit: what `priceRappen` is for, and the price of one main unit (micro units: 1 Rappen = 10'000).
    ...unitOf(r),
    unitPriceMicro: microPerMainUnit(priceOf(r.price_rappen, factorOf(r.purchase_factor) * MILLI)),
  };
}

/** Which order taught this price and whose word it was; nothing on a row nobody's word taught. */
function learnedFrom(ctx: WorkspaceContext, r: SupplierPriceRow): { learnedFrom?: Record<string, unknown> } {
  if (r.statement_id === null) return {};
  const word = ctx.store.db
    .prepare('SELECT s.*, o.number AS po_number FROM po_price_statement s JOIN purchase_order o ON o.workspace_id = s.workspace_id AND o.id = s.po_id WHERE s.workspace_id = ? AND s.id = ?')
    .get(ctx.workspaceId, r.statement_id) as (PriceStatementRow & { po_number: string }) | undefined;
  return word === undefined ? {} : { learnedFrom: { poId: word.po_id, poNumber: word.po_number, ...statementView(word) } };
}

/**
 * The read (P5): the price history for a supplier/item filter, plus the resolved effective price when
 * both are given, plus (D236 ek-price-shown, ek-price-item) `current`: the ONE price valid at `at` (today
 * by default) for each supplier and item pair in the filter, ordered by the item's supplier ranking. `fromQuantity`: the
 * prices valid that day that start at more than one main unit (`fromQty`), which `current` does not hold; empty with
 * `purchasing.price_breaks` off.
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

  const row = (r: SupplierPriceRow) => ({ ...mapRow(r, rankFor(r.supplier_contact_id, r.item_id)), ...learnedFrom(ctx, r) });
  const prices = rows.map(row);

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
  const fromQuantity: (ReturnType<typeof mapRow> & { fromQty: number })[] = [];
  for (const { supplierId, itemId } of pairs.values()) {
    const win = winningRow(ctx, supplierId, itemId, day, 1);
    if (win !== undefined) current.push(row(win));
    // At each quantity a price of the pair starts at, the same resolver says which one is ordered at.
    const starts = new Set(rows.filter((r) => r.supplier_contact_id === supplierId && r.item_id === itemId).map(startsAt));
    for (const fromQty of [...starts].sort((a, b) => a - b)) {
      const at = fromQty > 1 ? winningRow(ctx, supplierId, itemId, day, fromQty) : undefined;
      if (at !== undefined && startsAt(at) === fromQty) fromQuantity.push({ ...row(at), fromQty });
    }
  }
  current.sort((a, b) => {
    if (a.itemId !== b.itemId) return a.itemId.localeCompare(b.itemId);
    const ra = a.rank ?? Number.MAX_SAFE_INTEGER;
    const rb = b.rank ?? Number.MAX_SAFE_INTEGER;
    return ra - rb || a.priceRappen - b.priceRappen || a.supplierContactId.localeCompare(b.supplierContactId);
  });

  return ok({ prices, resolved, current, fromQuantity, at: day });
}

/** Why a price on a sent order taught nothing (`learnedPricesSkipped`). */
export type SkipReason = 'not_stated' | 'not_as_stated' | 'newer_word' | 'word_not_admitted' | 'two_prices' | 'list_is_newer' | 'not_whole_rappen';

export interface SkippedPrice {
  poLineId: string;
  itemId: string;
  unitPriceMicro: number;
  priceUnit: number;
  purchaseUnit: string | null;
  purchaseFactor: number | null;
  reason: SkipReason;
}

type LearnLine = PoLineRow & { item_id: string; purchase_unit: string | null; purchase_factor: number | null; price_source: string | null; blanket_line_id: string | null };

/** Is `b` a younger word than `a`: kept later, or said on a later day? */
const youngerWord = (a: PriceStatementRow, b: PriceStatementRow): boolean => b.seq > a.seq || (b.said_on ?? '') > (a.said_on ?? '');

/**
 * Did his list change after this word was said? A row entered after the word was kept, or valid today and from after the day
 * it was said, in any currency. A learned row is as old as the word that taught it, so there the two words are compared, never
 * the days of the two sends: of two waiting orders the later word wins, whichever is sent first.
 */
function listIsNewer(ctx: WorkspaceContext, supplierContactId: string, word: PriceStatementRow, day: string): boolean {
  const saidOn = word.said_on ?? bookDayOf(ctx, word.created_at);
  // An action price that has ended says nothing about today (`winningRow` leaves it out by the same setting).
  const ends = getSetting<string>(ctx, 'purchasing.price_valid_to') === 'on' ? 1 : 0;
  return (
    ctx.store.db
      .prepare(
        `SELECT 1 FROM supplier_item_price p
           LEFT JOIN po_price_statement s ON s.workspace_id = p.workspace_id AND s.id = p.statement_id
          WHERE p.workspace_id = @ws AND p.supplier_contact_id = @supplier AND p.item_id = @item
            AND (@ends = 0 OR p.valid_to IS NULL OR p.valid_to >= @day)
            AND CASE WHEN s.id IS NULL THEN p.created_at > @kept OR (p.valid_from > @said AND p.valid_from <= @day)
                     ELSE s.said_on > @said OR (s.said_on = @said AND s.created_at > @kept) END
          LIMIT 1`,
      )
      .get({ ws: ctx.workspaceId, supplier: supplierContactId, item: word.item_id, kept: word.created_at, said: saidOn, day, ends }) !== undefined
  );
}

/** Append the row a word teaches, in the unit `price` says it in. It takes the word itself, so nothing without one can be learned. */
function insertLearnedPrice(ctx: WorkspaceContext, supplierContactId: string, word: PriceStatementRow, price: PriceOnOrder, day: string, before: SupplierPriceRow | undefined): Record<string, unknown> {
  const factor = factorOf(price.purchaseFactor);
  return insertSupplierPrice(
    ctx,
    {
      supplierContactId,
      itemId: word.item_id,
      priceRappen: price.unitPriceMicro / (MICRO_PER_RAPPEN * price.priceUnit),
      currency: word.currency,
      validFrom: day,
      leadTimeDays: before?.lead_time_days ?? null,
      supplierSku: before?.supplier_sku ?? null,
      purchaseUnit: factor > 1 ? price.purchaseUnit : null,
      purchaseFactor: factor > 1 ? factor : null,
    },
    'learned',
    `po:${word.po_id}`,
    word.id,
  );
}

/**
 * D236 ek-use-price-learn (`purchasing.learn_supplier_price`, off by default): the ONE function that learns, called by the PO
 * send path alone, inside its transaction. A price is learned only from a word (`priceStatement.ts`): a person or a paper of the
 * supplier stated exactly this price on this order. A price without one teaches nothing, whatever it looks like, and
 * neither does an agreed price, which holds for the agreed quantity and term.
 *
 * A word is used once and only while it is news: not when a younger word of the order names another price, not when his list
 * changed after it, not when the order states two prices for the item, and never rounded (a supplier price is a whole number
 * of Rappen per its unit). 0.00 is a free sample. Each reason but the last and an unchanged price is answered in `skipped`.
 * Writes nothing with the setting off. §H-TENANT: the PO, its lines and its words are read in this workspace only.
 */
export function learnSupplierPricesFromPo(ctx: WorkspaceContext, poId: string): { learned: Record<string, unknown>[]; skipped: SkippedPrice[] } {
  const { taught, skipped, supplierContactId, day } = pricesToLearn(ctx, poId);
  return { learned: taught.map((t) => insertLearnedPrice(ctx, supplierContactId, t.word, t.price, day, t.before)), skipped };
}

/** A price an order teaches, the word that teaches it, and the row of his list it follows. */
export interface TaughtPrice {
  word: PriceStatementRow;
  price: PriceOnOrder;
  before: SupplierPriceRow | undefined;
}

/** What sending the order today would teach his list. Reads only, so the card of a waiting `po_send` says the same thing the send does. */
export function pricesToLearn(ctx: WorkspaceContext, poId: string): { taught: TaughtPrice[]; skipped: SkippedPrice[]; supplierContactId: string; day: string } {
  // The send day is today: the PO send path calls this inside its own transaction.
  const day = bookToday(ctx);
  const nothing = { taught: [], skipped: [], supplierContactId: '', day };
  if (getSetting<string>(ctx, 'purchasing.learn_supplier_price') !== 'on_send') return nothing;
  const po = ctx.store.db
    .prepare('SELECT id, supplier_contact_id, currency, kind FROM purchase_order WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, poId) as { id: string; supplier_contact_id: string; currency: string; kind: string | null } | undefined;
  if (po === undefined || po.kind === 'blanket') return nothing;
  const all = priceStatementsOf(ctx, poId);
  // With `own` a word an agent passed on neither teaches nor covers, outdates or takes back the word of a person.
  const ownOnly = getSetting<string>(ctx, 'purchasing.learn_price_word') === 'own';
  const rows = ownOnly ? wordsOfPersons(all) : all;
  const lines = (ctx.store.db.prepare('SELECT * FROM po_line WHERE workspace_id = ? AND po_id = ? AND item_id IS NOT NULL ORDER BY sort, id').all(ctx.workspaceId, poId) as LearnLine[])
    .filter((l) => !priceIsUnknown(l))
    .map((l) => {
      const m = lineMoneyOf(l);
      const price: PriceOnOrder = { itemId: l.item_id, currency: po.currency, unitPriceMicro: m.unitPriceMicro, priceUnit: m.priceUnit, purchaseUnit: l.purchase_unit, purchaseFactor: l.purchase_factor };
      return { l, price, mainMilli: m.qtyMilli * factorOf(l.purchase_factor) };
    });
  type Line = (typeof lines)[number];
  const taught: TaughtPrice[] = [];
  const skipped: SkippedPrice[] = [];
  const skip = ({ l, price }: Line, reason: SkipReason): void => {
    skipped.push({ poLineId: l.id, itemId: price.itemId, unitPriceMicro: price.unitPriceMicro, priceUnit: price.priceUnit, purchaseUnit: price.purchaseUnit, purchaseFactor: factorOf(price.purchaseFactor) > 1 ? price.purchaseFactor : null, reason });
  };
  /** The row the line's quantity wins today, and whether his list says this price already. */
  const listFor = ({ price, mainMilli }: Line): { win: SupplierPriceRow | undefined; same: boolean } => {
    const win = winningRow(ctx, po.supplier_contact_id, price.itemId, day, mainMilli / MILLI);
    if (win === undefined || win.currency !== po.currency) return { win, same: false };
    const listed = priceOf(win.price_rappen, factorOf(win.purchase_factor) * MILLI);
    const factor = factorOf(price.purchaseFactor);
    // The line's price is the row's price in the line's own unit (rounded to its micro grain when it does not divide).
    return { win, same: samePrice({ micro: price.unitPriceMicro, mainMilli: factor * price.priceUnit * MILLI }, listed) || price.unitPriceMicro === perOrderUnit(listed, factor, price.priceUnit) };
  };

  const stated = new Map<string, { line: Line; word: PriceStatementRow }[]>();
  for (const line of lines) {
    const { l, price } = line;
    if (l.blanket_line_id !== null || price.unitPriceMicro === 0) continue;
    const word = standingWord(rows, price);
    const words = standingWordsOfItem(rows, price.itemId);
    if (word === null) {
      if (['supplier', 'item_cost', 'blanket'].includes(l.price_source ?? '') || listFor(line).same) continue;
      if (standingWord(all, price) !== null) skip(line, 'word_not_admitted');
      else if (standingWordsOfItem(all, price.itemId).length > 0) skip(line, 'not_as_stated');
      else if (l.price_source === 'explicit') skip(line, 'not_stated');
      continue;
    }
    if (words.some((w) => w.id !== word.id && youngerWord(word, w) && !lines.some((other) => samePriceOnOrder(other.price, priceOfStatement(w))))) skip(line, 'newer_word');
    else stated.set(price.itemId, [...(stated.get(price.itemId) ?? []), { line, word }]);
  }
  for (const group of stated.values()) {
    const { line, word } = group[0]!;
    if (group.some((g) => g.word.id !== word.id)) {
      for (const g of group) skip(g.line, 'two_prices');
      continue;
    }
    const { win, same } = listFor(line);
    if (same) continue;
    if (listIsNewer(ctx, po.supplier_contact_id, word, day)) {
      skip(line, 'list_is_newer');
      continue;
    }
    // One price said two ways, on the line and in the word: the one the list can hold is taken, the line's first.
    const whole = [line.price, priceOfStatement(word)].find((p) => p.unitPriceMicro % (MICRO_PER_RAPPEN * p.priceUnit) === 0);
    if (whole === undefined) skip(line, 'not_whole_rappen');
    else taught.push({ word, price: whole, before: win });
  }
  return { taught, skipped, supplierContactId: po.supplier_contact_id, day };
}
