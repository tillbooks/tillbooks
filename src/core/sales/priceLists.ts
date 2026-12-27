/**
 * D00 US-D00.4: price lists and the single `resolvePrice` read model.
 *
 * A price list is scoped to exactly one contact OR one segment (the XOR is checked here, not by a DB
 * CHECK). Its prices are APPEND-ONLY history: `set_price` writes a new `price_list_item` row keyed by
 * `valid_from`, never updating a past one, so `resolvePrice` at any `at` selects a stored integer with
 * no arithmetic and no rounding point (Pattern P2/P5).
 *
 * `resolvePrice` is the ONE place a price is resolved (the OP1/P6 single-resolver discipline): the
 * precedence is **contact -> segment -> base**, and within a scope the latest `valid_from <= at` wins.
 * The item's own `default_unit_price_minor` is the base and is always defined, so resolution never
 * returns "not found" for an existing active item. Segment matching reads the contact's C00 `segments`
 * (`./segmentLists.ts`). A customer in several segments is priced by `items.price.segment_order`, and
 * the answer names the lists that competed.
 *
 * Every row and every query carries workspace_id (§H-TENANT); writes take an idempotencyKey
 * (§H-IDEMPOTENT).
 *
 * ## EVERY DATE IN THIS FILE IS A VALIDATED, NORMALISED ISO DAY (F2/F3, 2026-07-29)
 *
 * `valid_from <= at` is a STRING comparison, which is exactly right for `YYYY-MM-DD` and silently
 * wrong for anything else, and "silently wrong" here means a resolved price that is not the price the
 * operator set, snapshotted onto a document line that becomes an invoice. Both defects were real:
 *
 *  - `at` was accepted as any non-empty string. `'16.07.2026'`, the de-CH format this capability's own
 *    surface renders, sorts BELOW every `'2026-…'` row, so every contact price was skipped and the
 *    call fell back to the base price with `ok:true`. `'heute'` sorts ABOVE every row, so a price with
 *    `valid_from` in 2099 won.
 *  - `validFrom` was checked with an UNANCHORED, calendar-blind `/^\d{4}-\d{2}-\d{2}/`, so
 *    `'2026-13-99'` and `'2026-01-01-GARBAGE'` stored verbatim. A month-13 row sorts after every real
 *    date of its year, so the price the operator meant to set was inert for over a year while the
 *    surface showed the row as set, and history is append-only so it could only be shadowed.
 *
 * So both go through A05's `isValidRateDate` / `toIsoDay`, the validator this repo already owns for
 * exactly this hazard: rejected at the boundary, and stored and compared as the bare day, so a full
 * ISO instant and the day it names resolve to the same answer.
 *
 * ## A PRICE ROW CAN BE REMOVED, AND WHY THAT IS NOT A HOLE IN THE HISTORY (F6, 2026-07-30)
 *
 * Until now nothing removed a `price_list_item` row or a `price_list`. `deleteItem`'s reference census
 * counts `price_list_item`, so an item that had ever been priced could never be hard-deleted, and the
 * §8 browser flow ("falls back to base after list removal") described a step no verb could perform.
 * The fence was intended; that consequence was not.
 *
 * `unsetPriceListPrice` and `deletePriceList` close it, and the reason it is safe is specific rather
 * than general: **a document line SNAPSHOTS the price it resolved** (spec §2 US-D00.4), so the price
 * ROW is not the history any statutory claim rests on, unlike an A11 invoice line or a D01 movement.
 * Removing it changes what a FUTURE resolve answers and nothing that was ever issued. That is exactly
 * the property `document_line` does not have, and it is why these two verbs exist and no equivalent
 * ever will for a posted line.
 *
 * `deletePriceList` CASCADES its rows, deliberately. `price_list_item.price_list_id` is NOT NULL and
 * there is no verb and no query that reads a row except through its list, so a list deleted without
 * its rows would leave unreachable orphans that still count in `deleteItem`'s census: the precise hole
 * being closed, reopened one level down.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { CURRENCIES } from '../setup/enums.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { isValidRateDate, toIsoDay } from '../vat/rateEras.js';
import { bookToday, documentDayOf, INSTANT_WITH_OFFSET } from './documentNumbering.js';
import { getSetting } from '../settings/settings.js';
import { insertPriceRow, removePriceRows, removeListPriceRows, decidePriceRow, writeListScope } from './priceRowStore.js';
import { unitsOn, knowsUnit, unitFactor, convertUnitPrice, stockUnitOf, priceUnitOf, priceUnitFactor, unitSaid, type UnitDay, type UnitFactor } from './itemUnits.js';
import { unitPriceFor, type UnitPrice } from './lineWriter.js';
import { segmentEffects } from './segmentEffects.js';
import { listsOfSegments, segmentKey, segmentsOfContact, type SegmentList } from './segmentLists.js';

interface PriceListRow {
  id: string;
  workspace_id: string;
  name: string;
  contact_id: string | null;
  segment: string | null;
  /** G1 (row ort-price-site): a list scoped to a warehouse, read while `items.price.site_scope` is on. */
  warehouse_id?: string | null;
  created_at: string;
}

interface PriceRow {
  id: string;
  price_list_id: string;
  item_id: string;
  price_minor: number;
  currency: string;
  valid_from: string;
  created_at: string;
  /** G1 (US-D00.48): the last day the row is in force (null: until a later row), its unit, its break, its check. */
  valid_to?: string | null;
  unit?: string | null;
  min_qty_milli?: number | null;
  status?: string | null;
  created_by?: string | null;
}

interface ItemPriceFields {
  default_unit_price_minor: number;
  currency: string;
  archived: number;
}

function mapPriceList(row: PriceListRow) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    contactId: row.contact_id,
    segment: row.segment,
    createdAt: row.created_at,
    // G1: the key appears only on a site-scoped list, so a book without one sees the shape of today (US-D00.66).
    ...(typeof row.warehouse_id === 'string' && row.warehouse_id.length > 0 ? { warehouseId: row.warehouse_id } : {}),
  };
}

function readPriceList(ctx: WorkspaceContext, priceListId: string): PriceListRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM price_list WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, priceListId) as PriceListRow | undefined;
}

function contactExists(ctx: WorkspaceContext, contactId: string): boolean {
  const row = ctx.store.db
    .prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, contactId) as { id: string } | undefined;
  return row !== undefined;
}

function readItemPriceFields(ctx: WorkspaceContext, itemId: string): ItemPriceFields | undefined {
  return ctx.store.db
    .prepare('SELECT default_unit_price_minor, currency, archived FROM item WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, itemId) as ItemPriceFields | undefined;
}

/** Whether a table exists, so a census over a not-yet-installed capability's table degrades (P9). */
function tableExists(ctx: WorkspaceContext, table: string): boolean {
  const row = ctx.store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name: string } | undefined;
  return row !== undefined;
}

export interface UpsertPriceListInput {
  priceListId?: string | null;
  name?: string;
  contactId?: string | null;
  segment?: string | null;
  /** G1 (row ort-price-site): a list scoped to a warehouse instead; needs `items.price.site_scope` = `on`. */
  warehouseId?: string | null;
  idempotencyKey?: string;
}

/**
 * An OTHER price list already holding this exact scope, or undefined.
 *
 * Two lists in one scope made `resolvePrice` pick by insertion order (F4). It was deterministic,
 * `rowid` broke the tie, and that is the whole problem: which of two prices an agent quotes was
 * decided by which row was typed second, and nothing on the surface or in the payload said so. The
 * spec fixes precedence BETWEEN scopes (contact then segment then base) and says nothing about within
 * one, so the ambiguity is refused at the door rather than resolved by an invisible rule, mirroring
 * the `scope_ambiguous` discipline three lines up. One scope, at most one list, and the within-list
 * `valid_from` history stays the only thing that decides.
 */
function otherListInScope(
  ctx: WorkspaceContext,
  scope: { contactId: string | null; segment: string | null; warehouseId?: string | null },
  exceptId: string | null,
  /** An edit that keeps its segment: only an exact twin clashes, so a list of before the tag rule stays editable. */
  keepsSegment = false,
): PriceListRow | undefined {
  if (scope.contactId === null && scope.segment !== null && !keepsSegment) {
    const key = segmentKey(scope.segment);
    return (
      ctx.store.db.prepare('SELECT * FROM price_list WHERE workspace_id = ? AND segment IS NOT NULL AND id != ? ORDER BY created_at, rowid').all(ctx.workspaceId, exceptId ?? '') as PriceListRow[]
    ).find((l) => segmentKey(l.segment as string) === key);
  }
  const sql =
    scope.contactId !== null
      ? 'SELECT * FROM price_list WHERE workspace_id = ? AND contact_id = ? AND id != ? LIMIT 1'
      : scope.segment !== null
        ? 'SELECT * FROM price_list WHERE workspace_id = ? AND segment = ? AND id != ? LIMIT 1'
        : 'SELECT * FROM price_list WHERE workspace_id = ? AND warehouse_id = ? AND id != ? LIMIT 1';
  return ctx.store.db
    .prepare(sql)
    .get(ctx.workspaceId, scope.contactId ?? scope.segment ?? scope.warehouseId ?? '', exceptId ?? '') as PriceListRow | undefined;
}

/** G1: whether a warehouse exists in this workspace (§H-TENANT). Read only: the warehouse register is J00's. */
function warehouseExists(ctx: WorkspaceContext, warehouseId: string): boolean {
  if (!tableExists(ctx, 'warehouse')) return false;
  return ctx.store.db.prepare('SELECT 1 AS x FROM warehouse WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, warehouseId) !== undefined;
}

/** G1: whether price lists may be scoped to a warehouse (`items.price.site_scope`, default `off`). */
export function siteScopeOn(ctx: WorkspaceContext): boolean {
  return getSetting<string>(ctx, 'items.price.site_scope') === 'on';
}

export function upsertPriceList(ctx: WorkspaceContext, input: UpsertPriceListInput): Result {
  const editing = typeof input.priceListId === 'string' && input.priceListId.length > 0;
  const current = editing ? readPriceList(ctx, input.priceListId as string) : undefined;
  if (editing && current === undefined) return err('not_found', { priceListId: input.priceListId });

  const name = input.name !== undefined ? input.name.trim() : current?.name;
  if (name === undefined || name.length === 0) return err('invalid_input', { field: 'name' });

  const contactId = input.contactId !== undefined ? input.contactId : current?.contact_id ?? null;
  const segment =
    input.segment !== undefined ? (typeof input.segment === 'string' && input.segment.trim() !== '' ? input.segment.trim() : null) : current?.segment ?? null;

  // G1: a warehouse scope is the third form, read only while `items.price.site_scope` is on.
  const warehouseId =
    input.warehouseId !== undefined ? (input.warehouseId === '' ? null : input.warehouseId) : current?.warehouse_id ?? null;
  const hasWarehouse = typeof warehouseId === 'string' && warehouseId.length > 0;
  if (hasWarehouse && input.warehouseId !== undefined && !siteScopeOn(ctx)) {
    return err('setting_off', { setting: 'items.price.site_scope', field: 'warehouseId' });
  }

  // Scope is contact XOR segment (XOR warehouse, G1): exactly one is set (spec §4, scope_ambiguous otherwise).
  const hasContact = typeof contactId === 'string' && contactId.length > 0;
  const hasSegment = typeof segment === 'string' && segment.length > 0;
  if ([hasContact, hasSegment, hasWarehouse].filter(Boolean).length !== 1) {
    return err('scope_ambiguous', { contactId, segment, ...(hasWarehouse ? { warehouseId } : {}) });
  }
  if (hasContact && !contactExists(ctx, contactId as string)) return err('contact_not_found', { contactId });
  if (hasWarehouse && !warehouseExists(ctx, warehouseId as string)) return err('warehouse_unknown', { warehouseId });

  const run = (): Result => {
    // INSIDE `run`, so a replay under the same idempotencyKey still returns the stored success:
    // `rememberIdempotent` recalls before it computes, and the row this call itself wrote would
    // otherwise make its own replay look like a duplicate.
    const clash = otherListInScope(
      ctx,
      {
        contactId: hasContact ? (contactId as string) : null,
        segment: hasSegment ? (segment as string) : null,
        warehouseId: hasWarehouse ? (warehouseId as string) : null,
      },
      editing ? (input.priceListId as string) : null,
      editing && hasSegment && current?.segment === segment,
    );
    if (clash !== undefined) {
      return err('scope_taken', {
        contactId: hasContact ? contactId : null,
        segment: hasSegment ? segment : null,
        ...(hasWarehouse ? { warehouseId } : {}),
        priceListId: clash.id,
      });
    }

    if (editing) {
      // Critic F3: through the list-level twin of the price-row writer; a new scope under items.price.approval is
      // refused while the list prices (`price_change_needs_approval`).
      const written = writeListScope(ctx, input.priceListId as string, name, {
        contactId: hasContact ? (contactId as string) : null,
        segment: hasSegment ? (segment as string) : null,
        warehouseId: hasWarehouse ? (warehouseId as string) : null,
      });
      if (!written.ok) return written;
      return ok({ priceList: mapPriceList(readPriceList(ctx, input.priceListId as string) as PriceListRow) });
    }
    const id = ctx.ids.next('price_list');
    ctx.store.db
      .prepare('INSERT INTO price_list (id, workspace_id, name, contact_id, segment, warehouse_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, ctx.workspaceId, name, hasContact ? contactId : null, hasSegment ? segment : null, hasWarehouse ? warehouseId : null, ctx.clock.now());
    return ok({ priceList: mapPriceList(readPriceList(ctx, id) as PriceListRow) });
  };

  return keyedPriceAct(ctx, input.idempotencyKey, 'price_lists_upsert', run);
}

/** Carries a refusal out of the keyed transaction, so it rolls back and is never memoised under the key. */
class PriceRefusal {
  constructor(public readonly result: Result) {}
}

/**
 * Critic F6 (SR-B, US-A24.84): every price verb runs its act through here. With a key the first SUCCESS is memoised
 * and replayed; a refusal throws out of the transaction, so nothing is written, nothing is remembered, and the same
 * key may succeed later (the second person's accept under the key the author was refused with). Without a key the
 * act runs in one transaction.
 */
export function keyedPriceAct(ctx: WorkspaceContext, key: string | undefined, verb: string, run: () => Result): Result {
  const guarded = (): Result => {
    const r = run();
    if (!r.ok) throw new PriceRefusal(r);
    return r;
  };
  try {
    return typeof key === 'string' && key.length > 0 ? ctx.store.rememberIdempotent(ctx.workspaceId, key, verb, guarded) : ctx.store.tx(guarded);
  } catch (e) {
    if (e instanceof PriceRefusal) return e.result;
    throw e;
  }
}

export interface SetPriceInput {
  priceListId: string;
  itemId: string;
  priceMinor: number;
  currency?: string;
  validFrom: string;
  /** G1 (US-D00.48, row preis-valid-to): the last day in force; after it the resolver falls through to the next level. */
  validTo?: string | null;
  /** G1 (row preis-uom): the unit the price is per (default the stock unit); a non-stock unit needs `items.units`. */
  unit?: string | null;
  /** G1 (row preis-qty): the quantity break, in thousandths of the row's unit (from this quantity on). */
  minQtyMilli?: number | null;
  idempotencyKey?: string;
}

/** The G1 fields a row write shares between an item row and a group row, checked once. */
interface RowTerms {
  validFrom: string;
  validTo: string | null;
  unit: string | null;
  minQtyMilli: number | null;
}

/**
 * G1: validate and normalise the validity, unit and break of a row. A unit equal to the stock unit is stored as null,
 * so a legacy row and a row in the stock unit are one track. `itemId` null (a group row): only the stock unit or a
 * standard unit is judged per item at resolve time, so a non-null unit needs `items.units` and is kept as written.
 */
function rowTerms(
  ctx: WorkspaceContext,
  itemId: string | null,
  input: { validFrom: string; validTo?: string | null; unit?: string | null; minQtyMilli?: number | null },
): RowTerms | Result {
  // A real calendar day, anchored at both ends (see the header): the previous pattern let
  // '2026-13-99' and '2026-01-01-GARBAGE' through and both sort after every real date of their year.
  if (!isValidRateDate(input.validFrom)) return err('invalid_input', { field: 'validFrom' });
  const validFrom = toIsoDay(input.validFrom);
  let validTo: string | null = null;
  if (input.validTo !== undefined && input.validTo !== null && input.validTo !== '') {
    if (!isValidRateDate(input.validTo)) return err('invalid_input', { field: 'validTo' });
    validTo = toIsoDay(input.validTo);
    if (validTo < validFrom) return err('validity_invalid', { validFrom, validTo, reason: 'validTo is before validFrom' });
  }
  const stock = itemId === null ? null : stockUnitOf(ctx, itemId);
  let unit: string | null = typeof input.unit === 'string' && input.unit.length > 0 ? unitSaid(input.unit, stock) : null;
  if (unit !== null && unit === stock) unit = null;
  if (unit !== null) {
    if (!unitsOn(ctx)) return err('setting_off', { setting: 'items.units', field: 'unit' });
    if (itemId !== null && !knowsUnit(ctx, itemId, unit)) {
      return err('unit_factor_invalid', { itemId, unit, reason: 'the item has no factor for this unit' });
    }
  }
  let minQtyMilli: number | null = null;
  if (input.minQtyMilli !== undefined && input.minQtyMilli !== null) {
    if (!Number.isInteger(input.minQtyMilli) || input.minQtyMilli < 0) return err('invalid_input', { field: 'minQtyMilli' });
    minQtyMilli = input.minQtyMilli === 0 ? null : input.minQtyMilli;
  }
  return { validFrom, validTo, unit, minQtyMilli };
}

function isResult(x: RowTerms | Result): x is Result {
  return (x as Result).ok === false;
}

/**
 * G1 (US-D00.48): a write that would leave two rows covering one day on one track (list, item or group, unit,
 * break) is refused `price_rows_overlap`. Open rows (no `validTo`) keep today's rule, a later `validFrom` takes over,
 * so a plain price change never collides; a same-day row stays today's correction. What is refused: a row starting
 * inside a closed row, a closed row with another row starting inside it, and an open row placed before a closed one
 * (it would be hidden after the closed row ends, because the resolver never falls back to an older row).
 */
function overlapRow(
  ctx: WorkspaceContext,
  table: 'price_list_item' | 'price_list_group_price',
  key: { listId: string; column: 'item_id' | 'price_group'; value: string },
  terms: RowTerms,
): { id: string; valid_from: string; valid_to: string | null } | undefined {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, valid_from, valid_to FROM ${table}
       WHERE workspace_id = ? AND price_list_id = ? AND ${key.column} = ?
         AND COALESCE(unit, '') = ? AND COALESCE(min_qty_milli, 0) = ?
         AND (status IS NULL OR status IN ('accepted', 'pending'))`,
    )
    .all(ctx.workspaceId, key.listId, key.value, terms.unit ?? '', terms.minQtyMilli ?? 0) as {
    id: string;
    valid_from: string;
    valid_to: string | null;
  }[];
  const f = terms.validFrom;
  const t = terms.validTo;
  return rows.find((r) => {
    if (r.valid_from === f) return false;
    if (r.valid_to !== null && r.valid_from < f && f <= r.valid_to) return true;
    if (t !== null && r.valid_from > f && r.valid_from <= t) return true;
    if (t === null && r.valid_to !== null && r.valid_from > f) return true;
    return false;
  });
}

/** G1: the keys a row answers beyond today's, each only when set, so a row of today keeps its shape (US-D00.66). */
function rowExtras(row: { valid_to?: string | null; unit?: string | null; min_qty_milli?: number | null; status?: string | null; close_requested_by?: string | null }): Record<string, unknown> {
  return {
    ...(row.valid_to ? { validTo: row.valid_to } : {}),
    ...(row.unit ? { unit: row.unit } : {}),
    ...(typeof row.min_qty_milli === 'number' ? { minQtyMilli: row.min_qty_milli } : {}),
    ...(row.status ? { status: row.status } : {}),
    ...(row.close_requested_by ? { closeRequested: true } : {}),
  };
}

export function setPriceListPrice(ctx: WorkspaceContext, input: SetPriceInput): Result {
  const list = readPriceList(ctx, input.priceListId);
  if (list === undefined) return err('not_found', { priceListId: input.priceListId });

  const item = readItemPriceFields(ctx, input.itemId);
  if (item === undefined) return err('not_found', { itemId: input.itemId });

  if (!Number.isInteger(input.priceMinor) || input.priceMinor < 0) return err('invalid_price');
  if (input.currency !== undefined && !CURRENCIES.has(input.currency)) {
    return err('invalid_currency', { currency: input.currency });
  }
  const terms = rowTerms(ctx, input.itemId, input);
  if (isResult(terms)) return terms;
  const validFrom = terms.validFrom;
  const currency = input.currency ?? item.currency ?? baseCurrencyOf(ctx);

  const run = (): Result => {
    const clash = overlapRow(ctx, 'price_list_item', { listId: input.priceListId, column: 'item_id', value: input.itemId }, terms);
    if (clash !== undefined) {
      return err('price_rows_overlap', { priceListId: input.priceListId, itemId: input.itemId, priceRowId: clash.id, validFrom: clash.valid_from, validTo: clash.valid_to });
    }
    const { id, status } = insertPriceRow(ctx, 'price_list_item', {
      priceListId: input.priceListId,
      itemId: input.itemId,
      priceMinor: input.priceMinor,
      currency,
      validFrom,
      validTo: terms.validTo,
      unit: terms.unit,
      minQtyMilli: terms.minQtyMilli,
      createdAt: ctx.clock.now(),
    });
    return ok({
      priceListItem: {
        id,
        priceListId: input.priceListId,
        itemId: input.itemId,
        priceMinor: input.priceMinor,
        currency,
        validFrom,
        ...rowExtras({ valid_to: terms.validTo, unit: terms.unit, min_qty_milli: terms.minQtyMilli, status }),
      },
    });
  };

  return keyedPriceAct(ctx, input.idempotencyKey, 'price_lists_set_price', run);
}

export interface SetGroupPriceInput {
  priceListId: string;
  /** The price group of the items this row prices (`item.price_group`). */
  priceGroup: string;
  /** A fixed price per unit, integer Rappen; or */
  priceMinor?: number | null;
  /** an amount added to each item's base price (negative lowers it), integer Rappen; or */
  adjustMinor?: number | null;
  /**
   * a percent of each item's base price, in basis points (row preis-adjust): -1000 is 10 % off, 500 is 5 % on top.
   * The price per unit is rounded once, half-up, to a whole Rappen. Exactly one of the three.
   */
  adjustBp?: number | null;
  currency?: string;
  validFrom: string;
  validTo?: string | null;
  unit?: string | null;
  minQtyMilli?: number | null;
  idempotencyKey?: string;
}

/** Basis points a percent row or a set discount takes: -100 % to +1000 %, whole numbers. */
function validBp(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) >= -10000 && (v as number) <= 100000;
}

/**
 * G1 (row preis-adjust, R4): `amount x (10000 + bp) / 10000`, rounded ONCE, half-up, to a whole Rappen. The one
 * rounding point of a percent: the result is the price per unit the line stamps, so every reader that recomputes a
 * line total from the stamped price and quantity agrees with the stored total. `null` past the safe integer range.
 */
export function applyBp(amountMinor: number, bp: number): number | null {
  const scaled = amountMinor * (10000 + bp);
  if (!Number.isSafeInteger(scaled * 2 + 10000) || scaled < 0) return null;
  return Math.floor((scaled * 2 + 10000) / 20000);
}

/** The kit modes of `items.price.kit_mode` (row preis-kit). */
export const KIT_MODES = ['own', 'sum', 'sum_discounted'] as const;

/** What the price of a set is the sum of: the mode, the set's discount in force, and each component with its price unit. */
export interface KitInForce {
  readonly mode: 'sum' | 'sum_discounted';
  readonly discountBp: number;
  readonly components: readonly {
    readonly id: string;
    readonly quantityMilli: number;
    readonly priceMinor: number;
    readonly currency: string;
    /** 1/1 when the price is per stock unit; undefined when the price unit has no factor to it. */
    readonly priceUnit: ReturnType<typeof priceUnitFactor>;
  }[];
}

/** What `kitBase` reads of one component: its price, currency and price unit. */
export function kitPart(ctx: WorkspaceContext, itemId: string, at: UnitDay): Omit<KitInForce['components'][number], 'quantityMilli'> | undefined {
  const item = ctx.store.db
    .prepare('SELECT id, default_unit_price_minor AS priceMinor, currency FROM item WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, itemId) as { id: string; priceMinor: number; currency: string } | undefined;
  return item === undefined ? undefined : { ...item, priceUnit: priceUnitFactor(ctx, itemId, at) };
}

/**
 * Everything `kitBase` reads of the book, in one place, so what pins a drafted price (`item_kit_in_force`) reads the same.
 * `undefined` when the mode is `own` (the default, today) or the item has no components: the set's own price applies.
 */
export function kitInForce(ctx: WorkspaceContext, item: Pick<ItemG1Fields, 'kit_discount_bp'> & { id: string }, at: UnitDay): KitInForce | undefined {
  const mode = getSetting<string>(ctx, 'items.price.kit_mode');
  if (mode !== 'sum' && mode !== 'sum_discounted') return undefined;
  if (!tableExists(ctx, 'item_component')) return undefined;
  const comps = ctx.store.db
    .prepare(
      `SELECT c.component_item_id AS id, c.quantity_milli AS quantityMilli
         FROM item_component c JOIN item i ON i.id = c.component_item_id AND i.workspace_id = c.workspace_id
        WHERE c.workspace_id = ? AND c.set_item_id = ? ORDER BY c.position, c.rowid`,
    )
    .all(ctx.workspaceId, item.id) as { id: string; quantityMilli: number }[];
  if (comps.length === 0) return undefined;
  return {
    mode,
    discountBp: mode === 'sum_discounted' && validBp(item.kit_discount_bp) ? item.kit_discount_bp : 0,
    components: comps.map((c) => ({ quantityMilli: c.quantityMilli, ...(kitPart(ctx, c.id, at) as NonNullable<ReturnType<typeof kitPart>>) })),
  };
}

/**
 * G1 (row preis-kit): the BASE price of a set under `items.price.kit_mode` = `sum` or `sum_discounted`: the sum of its
 * components' base prices x their quantities (in each component's stock unit), less the set's `kit_discount_bp` under
 * `sum_discounted`, rounded ONCE, half-up, over the whole sum (R4). Stated per the set's stock unit. `undefined` when
 * the set's own price applies (`kitInForce`).
 */
export function kitBase(ctx: WorkspaceContext, item: ItemG1Fields & { id: string }, at: UnitDay): Result<{ price: number; sum: number; discountBp: number }> | undefined {
  const kit = kitInForce(ctx, item, at);
  if (kit === undefined) return undefined;
  let totalMilli = 0;
  for (const c of kit.components) {
    if (c.currency !== item.currency) return err('set_component_currency', { itemId: c.id, componentCurrency: c.currency, setCurrency: item.currency });
    const from = c.priceUnit.factor;
    const perStock = from === undefined ? null : convertUnitPrice(c.priceMinor, from, { num: 1, den: 1 });
    if (perStock === null) return err('unit_conversion_inexact', { itemId: c.id, reason: 'the component price per stock unit is not a whole Rappen' });
    totalMilli += perStock * c.quantityMilli;
  }
  // One rounding point over the whole set: totalMilli x (10000 - d) / (1000 x 10000), half-up.
  const scaled = totalMilli * (10000 - kit.discountBp);
  const den = 1000 * 10000;
  if (!Number.isSafeInteger(scaled * 2 + den) || scaled < 0) return err('invalid_price', { itemId: item.id, reason: 'the set sum is out of range' });
  // `sum` and `discountBp` only describe the answer (D04.1): the price is rounded once, from the exact sum.
  return ok({ price: Math.floor((scaled * 2 + den) / (2 * den)), sum: Math.floor((totalMilli * 2 + 1000) / 2000), discountBp: kit.discountBp });
}

/** The shape a price group code takes (a short token, the same as a unit code). */
const PRICE_GROUP_CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

/**
 * G1 (US-D00.48, row preis-item-group): one rule in a list for every item of a price group. An item's own row in the
 * same list wins over the group row; the group row is read only when the list has no row in force for the item.
 */
export function setPriceListGroupPrice(ctx: WorkspaceContext, input: SetGroupPriceInput): Result {
  const list = readPriceList(ctx, input.priceListId);
  if (list === undefined) return err('not_found', { priceListId: input.priceListId });
  if (typeof input.priceGroup !== 'string' || !PRICE_GROUP_CODE.test(input.priceGroup)) return err('invalid_input', { field: 'priceGroup' });
  const hasPrice = input.priceMinor !== undefined && input.priceMinor !== null;
  const hasAdjust = input.adjustMinor !== undefined && input.adjustMinor !== null;
  const hasBp = input.adjustBp !== undefined && input.adjustBp !== null;
  if (Number(hasPrice) + Number(hasAdjust) + Number(hasBp) !== 1) {
    return err('invalid_input', { field: 'priceMinor', reason: 'exactly one of priceMinor, adjustMinor and adjustBp' });
  }
  if (hasPrice && (!Number.isInteger(input.priceMinor) || (input.priceMinor as number) < 0)) return err('invalid_price');
  if (hasAdjust && !Number.isInteger(input.adjustMinor)) return err('invalid_input', { field: 'adjustMinor' });
  if (hasBp && !validBp(input.adjustBp)) return err('invalid_input', { field: 'adjustBp', reason: 'basis points, a whole number from -10000 to 100000' });
  if (input.currency !== undefined && !CURRENCIES.has(input.currency)) return err('invalid_currency', { currency: input.currency });
  const terms = rowTerms(ctx, null, input);
  if (isResult(terms)) return terms;
  const currency = input.currency ?? baseCurrencyOf(ctx);

  const run = (): Result => {
    const clash = overlapRow(ctx, 'price_list_group_price', { listId: input.priceListId, column: 'price_group', value: input.priceGroup }, terms);
    if (clash !== undefined) {
      return err('price_rows_overlap', { priceListId: input.priceListId, priceGroup: input.priceGroup, priceRowId: clash.id, validFrom: clash.valid_from, validTo: clash.valid_to });
    }
    const { id, status } = insertPriceRow(ctx, 'price_list_group_price', {
      priceListId: input.priceListId,
      priceGroup: input.priceGroup,
      priceMinor: hasPrice ? (input.priceMinor as number) : null,
      adjustMinor: hasAdjust ? (input.adjustMinor as number) : null,
      adjustBp: hasBp ? (input.adjustBp as number) : null,
      currency,
      validFrom: terms.validFrom,
      validTo: terms.validTo,
      unit: terms.unit,
      minQtyMilli: terms.minQtyMilli,
      createdAt: ctx.clock.now(),
    });
    return ok({
      groupPrice: {
        id,
        priceListId: input.priceListId,
        priceGroup: input.priceGroup,
        ...(hasPrice ? { priceMinor: input.priceMinor } : hasAdjust ? { adjustMinor: input.adjustMinor } : { adjustBp: input.adjustBp }),
        currency,
        validFrom: terms.validFrom,
        ...rowExtras({ valid_to: terms.validTo, unit: terms.unit, min_qty_milli: terms.minQtyMilli, status }),
      },
    });
  };
  return keyedPriceAct(ctx, input.idempotencyKey, 'price_lists_set_group_price', run);
}

export interface PriceChangeDecideInput {
  priceRowId: string;
  decision: 'accept' | 'reject';
  idempotencyKey?: string;
}

/**
 * G1 (US-D00.48, row preis-approve; R5): accept or reject a pending price row. One guarded update (`pending` to the
 * decision, row count 1, else `price_change_decided`), so two accepts and a replay write one row. While
 * `items.price.approval` is `by_other` the person who entered the row may not decide it (`approval_by_submitter`;
 * an agent seat of the same person counts as that person, `samePerson`). A pending row is invisible to the resolver.
 */
export function decidePriceChange(ctx: WorkspaceContext, input: PriceChangeDecideInput): Result {
  if (input.decision !== 'accept' && input.decision !== 'reject') return err('invalid_input', { field: 'decision' });
  const run = (): Result => decidePriceRow(ctx, input.priceRowId, input.decision);
  return keyedPriceAct(ctx, input.idempotencyKey, 'price_change_decide', run);
}

export interface UnsetPriceInput {
  priceListId: string;
  /** The item whose rows go; or (G1) */
  itemId?: string;
  /** a price group whose group rows go (exactly one of the two). */
  priceGroup?: string;
  /** Remove only the row effective from this day. Absent removes the item's whole history in the list. */
  validFrom?: string | null;
  idempotencyKey?: string;
}

/**
 * Remove an item's price from a list: one dated row, or the item's whole history in that list.
 *
 * The two granularities are one verb because they are one intent expressed at two scales. Without
 * `validFrom` the meaning is "this list no longer prices this item", which is what makes `resolvePrice`
 * fall through to the next scope and what lets `deleteItem`'s census reach zero. With `validFrom` the
 * meaning is "that dated row was a mistake", which is the only way to retract an append-only history
 * row that would otherwise have to be shadowed by a later one for ever.
 *
 * Idempotent ON ROWS rather than on the answer: `removed` reports how many rows this call took away,
 * so a replay under the same key returns the stored count and a second call without a key returns
 * `removed: 0`. Either way the row count afterwards is the same, which is the invariant that matters.
 */
export function unsetPriceListPrice(ctx: WorkspaceContext, input: UnsetPriceInput): Result {
  const list = readPriceList(ctx, input.priceListId);
  if (list === undefined) return err('not_found', { priceListId: input.priceListId });
  const group = typeof input.priceGroup === 'string' && input.priceGroup.length > 0 ? input.priceGroup : null;
  if (group === null && (typeof input.itemId !== 'string' || input.itemId.length === 0)) {
    return err('invalid_input', { field: 'itemId' });
  }
  if (group !== null && input.itemId !== undefined) return err('invalid_input', { field: 'priceGroup', reason: 'exactly one of itemId and priceGroup' });

  // Same validator as `setPriceListPrice`, for the same reason: a `validFrom` that does not sort
  // would silently match no row and read as a successful removal (see the header).
  const given = typeof input.validFrom === 'string' && input.validFrom.length > 0 ? input.validFrom : null;
  if (given !== null && !isValidRateDate(given)) return err('invalid_input', { field: 'validFrom' });
  const validFrom = given === null ? null : toIsoDay(given);

  const run = (): Result => {
    // G1: through the one price-row writer, so items.price.approval turns an accepted row's removal into a close
    // request another person accepts (priceRowStore.ts); off, the rows are deleted exactly as before.
    const [table, column, key] = group === null ? (['price_list_item', 'item_id', input.itemId] as const) : (['price_list_group_price', 'price_group', group] as const);
    const result =
      validFrom === null
        ? removePriceRows(ctx, table, `price_list_id = ? AND ${column} = ?`, [input.priceListId, key])
        : removePriceRows(ctx, table, `price_list_id = ? AND ${column} = ? AND valid_from = ?`, [input.priceListId, key, validFrom]);
    if (!result.ok) return result;
    const closeRequested = result.closeRequested as number;
    return ok({
      priceListId: input.priceListId,
      ...(group === null ? { itemId: input.itemId } : { priceGroup: group }),
      validFrom,
      removed: result.removed as number,
      ...(closeRequested > 0 ? { closeRequested } : {}),
    });
  };

  return keyedPriceAct(ctx, input.idempotencyKey, 'price_lists_unset_price', run);
}

/**
 * Delete a price list and, with it, its price rows.
 *
 * The census mirrors `deleteItem`'s: anything that still POINTS AT the list refuses the delete with
 * `price_list_referenced` and its reference kinds, so nothing is ever stranded on a dead id. Today the
 * only candidate is a G00 `custom_field_value` keyed on (`entity_kind`, `entity_id`), and spec §6b
 * registers `price_list` as an OP3 entity kind, which is deferred to G00's own wiring pass. The check
 * is here BEFORE that line lands rather than after: it is guarded by `tableExists` exactly as
 * `deleteItem`'s is, so it costs nothing today and cannot be forgotten the day the enum line arrives.
 *
 * `price_list_item` is NOT in the census; it is cascaded (see the header). That asymmetry is the whole
 * decision: a price row has no reader apart from its list, and a document line already holds the
 * snapshot of whatever it resolved.
 */
export function deletePriceList(
  ctx: WorkspaceContext,
  input: { priceListId: string; idempotencyKey?: string },
): Result {
  const run = (): Result => {
    const existing = readPriceList(ctx, input.priceListId);
    if (existing === undefined) return err('not_found', { priceListId: input.priceListId });

    const refs: string[] = [];
    if (tableExists(ctx, 'custom_field_value')) {
      const row = ctx.store.db
        .prepare(
          "SELECT COUNT(*) AS n FROM custom_field_value WHERE workspace_id = ? AND entity_kind = 'price_list' AND entity_id = ?",
        )
        .get(ctx.workspaceId, input.priceListId) as { n: number };
      if (row.n > 0) refs.push('custom_field_value');
    }
    if (refs.length > 0) return err('price_list_referenced', { priceListId: input.priceListId, refs });

    // G1: item and group rows both go, through the one price-row writer (refused under items.price.approval while
    // a live row remains, so the list delete is no way around the close request).
    const cleared = removeListPriceRows(ctx, input.priceListId);
    if (!cleared.ok) return cleared;
    const removed = cleared.removed as number;
    ctx.store.db
      .prepare('DELETE FROM price_list WHERE workspace_id = ? AND id = ?')
      .run(ctx.workspaceId, input.priceListId);
    return ok({ priceListId: input.priceListId, deleted: true, removedPrices: removed });
  };

  // One transaction either way (the cascade and the list row commit together); a refusal is never memoised (F6).
  return keyedPriceAct(ctx, input.idempotencyKey, 'price_lists_delete', run);
}

export function listPriceLists(ctx: WorkspaceContext, input: { segmentEffects?: boolean; at?: string; limit?: number; offset?: number } = {}): Result {
  const effects = input.segmentEffects === true ? segmentEffects(ctx, input) : undefined;
  if (effects !== undefined && !effects.ok) return effects;
  const rows = ctx.store.db
    .prepare('SELECT * FROM price_list WHERE workspace_id = ? ORDER BY name')
    .all(ctx.workspaceId) as PriceListRow[];
  return ok({ priceLists: rows.map(mapPriceList), ...(effects !== undefined ? { segmentEffects: (effects as unknown as { effects: unknown }).effects } : {}) });
}

export function getPriceList(ctx: WorkspaceContext, input: { priceListId: string }): Result {
  const list = readPriceList(ctx, input.priceListId);
  if (list === undefined) return err('not_found', { priceListId: input.priceListId });
  const prices = ctx.store.db
    .prepare(
      'SELECT id, price_list_id, item_id, price_minor, currency, valid_from, created_at, valid_to, unit, min_qty_milli, status, close_requested_by FROM price_list_item WHERE workspace_id = ? AND price_list_id = ? ORDER BY item_id, valid_from DESC',
    )
    .all(ctx.workspaceId, input.priceListId) as PriceRow[];
  return ok({
    priceList: mapPriceList(list),
    prices: prices.map((p) => ({
      id: p.id,
      itemId: p.item_id,
      priceMinor: p.price_minor,
      currency: p.currency,
      validFrom: p.valid_from,
      ...rowExtras(p),
    })),
    // G1: the group rows, a key only when the list has one (US-D00.66: a list of today keeps its shape).
    ...groupRowsOf(ctx, input.priceListId),
  });
}

function groupRowsOf(ctx: WorkspaceContext, priceListId: string): Record<string, unknown> {
  const rows = ctx.store.db
    .prepare('SELECT * FROM price_list_group_price WHERE workspace_id = ? AND price_list_id = ? ORDER BY price_group, valid_from DESC')
    .all(ctx.workspaceId, priceListId) as (GroupRow & { created_at: string })[];
  if (rows.length === 0) return {};
  return {
    groupPrices: rows.map((g) => ({
      id: g.id,
      priceGroup: g.price_group,
      ...(g.price_minor !== null ? { priceMinor: g.price_minor } : g.adjust_minor !== null ? { adjustMinor: g.adjust_minor } : { adjustBp: g.adjust_bp }),
      currency: g.currency,
      validFrom: g.valid_from,
      ...rowExtras(g),
    })),
  };
}

/** G1: a group row (`price_list_group_price`). */
interface GroupRow {
  id: string;
  price_list_id: string;
  price_group: string;
  price_minor: number | null;
  adjust_minor: number | null;
  adjust_bp: number | null;
  currency: string;
  valid_from: string;
  valid_to: string | null;
  unit: string | null;
  min_qty_milli: number | null;
  status: string | null;
}

/** A row the picker considers: an item row or a group row, in one shape. */
interface Candidate {
  id: string;
  price_list_id: string;
  price_minor: number | null;
  adjust_minor: number | null;
  adjust_bp: number | null;
  currency: string;
  valid_from: string;
  valid_to: string | null;
  /** null: the stock unit, also for a row that names it. */
  unit: string | null;
  min_qty_milli: number | null;
  /** The unit as written, where the row names the item's own stock unit: such rows replace and end each other, no others. */
  written?: string;
}

/** What one row can replace: the rows of the same unit, as written, and the same break. */
const trackOf = (r: Candidate): string => `${r.written ?? r.unit ?? ''}|${r.min_qty_milli ?? 0}`;

/** What the line asks the picker: the day, the line's unit and factor (null: the stock unit), the quantity. */
interface PickTerms {
  at: string;
  lineUnit: string | null;
  lineFactor: UnitFactor;
  quantityMilli: number;
}

/**
 * The rows of one item or group for the question about `itemId`. A row that names the item's own stock unit («15.00 pro
 * kg» for an item kept in kg) is a row in the stock unit: the unit is taken away here, once for every reader. It stays on
 * a track of its own (`written`), so its last day ends nothing but itself: a price per kg for June beside one without a
 * unit for the year leaves the year's price in force from July. Such a row is a group row (each item of the group has its
 * own stock unit) or one written before the item changed its unit; the writer stores none for an item row. While
 * `items.units` is off a row that names a unit counts nowhere, so there it keeps it.
 */
function candidates(
  ctx: WorkspaceContext,
  itemId: string,
  table: 'price_list_item' | 'price_list_group_price',
  column: 'item_id' | 'price_group',
  value: string,
  listIds: string[],
  at: string,
  waitingToo = false,
): Candidate[] {
  if (listIds.length === 0) return [];
  const placeholders = listIds.map(() => '?').join(', ');
  const priceCols = table === 'price_list_item' ? 'price_minor, NULL AS adjust_minor, NULL AS adjust_bp' : 'price_minor, adjust_minor, adjust_bp';
  // Accepted rows only (status null is a row of before G1, or a row written while no check was asked): a pending
  // or rejected row is invisible, so the resolver keeps answering the accepted price meanwhile (R5).
  const rows = ctx.store.db
    .prepare(
      `SELECT id, price_list_id, ${priceCols}, currency, valid_from, valid_to, unit, min_qty_milli FROM ${table}
       WHERE workspace_id = ? AND ${column} = ? AND valid_from <= ? AND price_list_id IN (${placeholders})
         AND (status IS NULL OR status = 'accepted'${waitingToo ? " OR status = 'pending'" : ''})
       ORDER BY valid_from DESC, created_at DESC, rowid DESC`,
    )
    .all(ctx.workspaceId, value, at, ...listIds) as Candidate[];
  if (rows.every((r) => r.unit === null) || !unitsOn(ctx)) return rows;
  const stock = stockUnitOf(ctx, itemId);
  return rows.map((r) => (r.unit !== null && r.unit === stock ? { ...r, unit: null, written: r.unit } : r));
}

/**
 * G1 THE PICKER (US-D00.48, R4). The rows of one level (one or more lists) for an item or a group, at a day:
 *
 *  1. Tracks: rows sharing (unit, break). Per track the head is the latest `valid_from <= at` (a same-day correction
 *     winning by `created_at`, then `rowid`: today's rule, unchanged). A head whose `valid_to` is before `at` leaves
 *     the track EMPTY: never an older row of the same list (the 01.07 gap falls through to the next level).
 *     The stock unit can have two tracks per break, one that names it and one that does not: of two heads in force the
 *     later first day wins, on one day the one written later (the order of `candidates`, which `heads` keeps).
 *  2. Unit, then break (critic 19.12.2026 F5, the fallback order spelled out): first the tracks in the line's unit,
 *     the one with the highest `min_qty` the line reaches; if none of them is reached (or there are none), the
 *     tracks in the stock unit the same way, converted later. So a list with a piece row and a box row from 5 boxes
 *     prices 1 box at the piece price x 12, never at the base. The caller then tries the item's group rows, then
 *     the next level (segment, site), then the base: `test/masterdata/price-fallback-order.test.mjs` asserts it.
 *  3. Break: compared in the row's unit (the line quantity converted with the line's factor first: 1 box of 12 hits
 *     a break from 10 pieces). No reached track in either unit: empty.
 *
 * A level with no row at all, and today's rows (no end, no unit, no break), behave exactly as before.
 */
function pick(ctx: WorkspaceContext, itemId: string, rows: Candidate[], terms: PickTerms): Candidate | undefined {
  if (rows.length === 0) return undefined;
  const heads = new Map<string, Candidate>();
  for (const r of rows) {
    if (!heads.has(trackOf(r))) heads.set(trackOf(r), r);
  }
  const live = [...heads.values()].filter((r) => r.valid_to === null || r.valid_to >= terms.at);
  const inLineUnit = pickReached(ctx, itemId, live.filter((r) => (r.unit ?? null) === terms.lineUnit), terms);
  if (inLineUnit !== undefined || terms.lineUnit === null) return inLineUnit;
  return pickReached(ctx, itemId, live.filter((r) => r.unit === null), terms);
}

/** Of one unit's tracks, the one with the highest break the line reaches (compared in the row's unit), or none. */
function pickReached(ctx: WorkspaceContext, itemId: string, pool: Candidate[], terms: PickTerms): Candidate | undefined {
  let best: Candidate | undefined;
  for (const r of pool) {
    const rowFactor = r.unit === null ? { num: 1, den: 1 } : unitFactor(ctx, itemId, r.unit, { at: terms.at });
    if (rowFactor === undefined) continue;
    const min = r.min_qty_milli ?? 0;
    // q_line x line / row >= min, compared in integers: q x line.num x row.den >= min x line.den x row.num.
    const reached = terms.quantityMilli * terms.lineFactor.num * rowFactor.den >= min * terms.lineFactor.den * rowFactor.num;
    if (!reached) continue;
    if (best === undefined || min > (best.min_qty_milli ?? 0)) best = r;
  }
  return best;
}

/**
 * The effective price_list_item for one item across a set of lists at `at` in the stock unit with no break: today's
 * rule (the latest `valid_from <= at`, a same-day correction winning by `created_at`, then `rowid`), plus G1's end:
 * a row past its `valid_to` answers nothing, never an older row.
 */
function effectiveIn(
  ctx: WorkspaceContext,
  listIds: string[],
  itemId: string,
  at: string,
): Candidate | undefined {
  return pick(ctx, itemId, candidates(ctx, itemId, 'price_list_item', 'item_id', itemId, listIds, at), {
    at,
    lineUnit: null,
    lineFactor: { num: 1, den: 1 },
    quantityMilli: 1000,
  });
}

/**
 * P00 (critic F3): the effective row of ONE named list for an item on a day, by the engine's own rule
 * (`effectiveIn`: latest `valid_from <= at`, a same-day correction winning by `created_at`, then `rowid`). Read
 * only; `at` must already be an ISO day. Undefined when the list carries no row in force.
 */
export function priceListPriceAt(ctx: WorkspaceContext, priceListId: string, itemId: string, at: string): { priceMinor: number; currency: string } | undefined {
  const hit = effectiveIn(ctx, [priceListId], itemId, at);
  return hit === undefined || hit.price_minor === null ? undefined : { priceMinor: hit.price_minor, currency: hit.currency };
}

/** A price list that has a row for an item, or for its price group, in a span of days; `rows` are what its price can step on. */
export interface ListOfItem {
  readonly id: string;
  readonly name: string;
  readonly contactId: string | null;
  readonly segment: string | null;
  readonly warehouseId: string | null;
  readonly rows: readonly { valid_from: string; valid_to: string | null; unit: string | null; min_qty_milli: number | null }[];
}

/**
 * The lists that can price an item between two days: who has a row, never which row wins (`chargedPrice` says that). Read
 * only; a row a second person has not accepted counts nowhere, a warehouse's list only while the sites are priced.
 */
export function listsOfItem(ctx: WorkspaceContext, itemId: string, from: string, to: string): ListOfItem[] {
  const accepted = "(r.status IS NULL OR r.status = 'accepted')";
  const rows = ctx.store.db
    .prepare(
      `SELECT r.price_list_id, r.valid_from, r.valid_to, r.unit, r.min_qty_milli FROM price_list_item r
        WHERE r.workspace_id = ? AND r.item_id = ? AND r.valid_from <= ? AND (r.valid_to IS NULL OR r.valid_to >= ?) AND ${accepted}
       UNION ALL
       SELECT r.price_list_id, r.valid_from, r.valid_to, r.unit, r.min_qty_milli FROM price_list_group_price r
         JOIN item i ON i.workspace_id = r.workspace_id AND i.price_group = r.price_group AND i.price_group <> ''
        WHERE r.workspace_id = ? AND i.id = ? AND r.valid_from <= ? AND (r.valid_to IS NULL OR r.valid_to >= ?) AND ${accepted}`,
    )
    .all(ctx.workspaceId, itemId, to, from, ctx.workspaceId, itemId, to, from) as (ListOfItem['rows'][number] & { price_list_id: string })[];
  if (rows.length === 0) return [];
  const byList = new Map<string, ListOfItem['rows'][number][]>();
  for (const { price_list_id: id, ...r } of rows) byList.set(id, [...(byList.get(id) ?? []), r]);
  const lists = ctx.store.db.prepare('SELECT * FROM price_list WHERE workspace_id = ? ORDER BY name, id').all(ctx.workspaceId) as PriceListRow[];
  const sites = siteScopeOn(ctx);
  return lists.flatMap((l) => {
    const own = byList.get(l.id);
    const warehouseId = l.warehouse_id ?? null;
    return own === undefined || (warehouseId !== null && !sites) ? [] : [{ id: l.id, name: l.name, contactId: l.contact_id, segment: l.segment, warehouseId, rows: own }];
  });
}

/** The customer's own price lists, the first level of the resolver. */
export function listsOfContact(ctx: WorkspaceContext, contactId: string): string[] {
  return (ctx.store.db.prepare('SELECT id FROM price_list WHERE workspace_id = ? AND contact_id = ?').all(ctx.workspaceId, contactId) as { id: string }[]).map((r) => r.id);
}

/** The price lists of a warehouse (read only while `items.price.site_scope` is on). */
export function listsOfWarehouse(ctx: WorkspaceContext, warehouseId: string): string[] {
  return (ctx.store.db.prepare('SELECT id FROM price_list WHERE workspace_id = ? AND warehouse_id = ?').all(ctx.workspaceId, warehouseId) as { id: string }[]).map((r) => r.id);
}

/** D04.1: a row of a list that could price the question and does not, with the reason. */
export interface UnusedRow {
  id: string;
  priceListId: string;
  viaGroup: boolean;
  reason: 'quantity' | 'other_unit' | 'unit_not_read' | 'not_yet' | 'ended' | 'waiting' | 'item_before_group';
  priceMinor: number | null;
  adjustMinor: number | null;
  adjustBp: number | null;
  currency: string;
  unit: string | null;
  validFrom: string;
  validTo: string | null;
  minQtyMilli: number | null;
}

/**
 * D04.1: the rows of ONE list that do not price the question, each with its reason, by the picker's own tracks: the
 * head of a track is the row in force, an older one is history and is not named. A row that is reached but stands
 * behind a higher break, the unit of the line or the other spelling of the stock unit is not named either. A reason is a fact of the row beside THIS question
 * (its break is not reached, its first day has not come), never a word about another quantity or another day.
 * `unit_not_read`: a row that names a unit while `items.units` is off.
 * Read only; the price stays `pick`'s.
 */
export function unusedRows(
  ctx: WorkspaceContext,
  q: { itemId: string; priceListId: string; at: string; unit: string | null; factor: UnitFactor; quantityMilli: number },
): UnusedRow[] {
  const item = ctx.store.db.prepare('SELECT unit, price_group FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, q.itemId) as
    | { unit: string | null; price_group: string | null }
    | undefined;
  if (item === undefined) return [];
  const terms: PickTerms = { at: q.at, lineUnit: q.unit === item.unit ? null : q.unit, lineFactor: q.factor, quantityMilli: q.quantityMilli };
  const out: UnusedRow[] = [];
  const group = typeof item.price_group === 'string' && item.price_group.length > 0 ? item.price_group : null;
  /** The unit keeps a row from this line, whatever the quantity and the day. */
  const units = unitsOn(ctx);
  const byUnit = (r: Candidate): 'unit_not_read' | 'other_unit' | null =>
    r.unit === null ? null : !units ? 'unit_not_read' : r.unit !== terms.lineUnit ? 'other_unit' : null;
  const level = (table: 'price_list_item' | 'price_list_group_price', column: 'item_id' | 'price_group', value: string, itemRowWon: boolean): boolean => {
    const viaGroup = table === 'price_list_group_price';
    const add = (r: Candidate, reason: UnusedRow['reason']): void => {
      out.push({
        id: r.id, priceListId: r.price_list_id, viaGroup, reason, priceMinor: r.price_minor, adjustMinor: r.adjust_minor, adjustBp: r.adjust_bp,
        currency: r.currency, unit: r.unit ?? item.unit, validFrom: r.valid_from, validTo: r.valid_to, minQtyMilli: r.min_qty_milli,
      });
    };
    const inForce = candidates(ctx, q.itemId, table, column, value, [q.priceListId], q.at);
    const hit = pick(ctx, q.itemId, inForce, terms);
    if (itemRowWon) {
      if (hit !== undefined) add(hit, 'item_before_group');
    } else {
      const heads = new Map<string, Candidate>();
      for (const r of inForce) if (!heads.has(trackOf(r))) heads.set(trackOf(r), r);
      for (const r of heads.values()) {
        if (r.id === hit?.id) continue;
        const unit = byUnit(r);
        if (r.valid_to !== null && r.valid_to < q.at) add(r, 'ended');
        else if (unit !== null) add(r, unit);
        else if (pick(ctx, q.itemId, [r], terms) === undefined) add(r, 'quantity');
      }
    }
    // The next row of each track, and the rows a second person has not accepted yet.
    const later = candidates(ctx, q.itemId, table, column, value, [q.priceListId], '9999-12-31').filter((r) => r.valid_from > q.at);
    const next = new Map<string, Candidate>();
    for (const r of later) if (next.get(trackOf(r)) === undefined || r.valid_from < (next.get(trackOf(r)) as Candidate).valid_from) next.set(trackOf(r), r);
    for (const r of next.values()) add(r, byUnit(r) ?? 'not_yet');
    const accepted = new Set(candidates(ctx, q.itemId, table, column, value, [q.priceListId], '9999-12-31').map((r) => r.id));
    for (const r of candidates(ctx, q.itemId, table, column, value, [q.priceListId], '9999-12-31', true)) {
      if (!accepted.has(r.id) && (r.valid_to === null || r.valid_to >= q.at)) add(r, 'waiting');
    }
    return hit !== undefined;
  };
  const won = level('price_list_item', 'item_id', q.itemId, false);
  if (group !== null) level('price_list_group_price', 'price_group', group, won);
  return out;
}

export interface ResolvePriceInput {
  itemId: string;
  contactId?: string | null;
  at?: string | null;
  /** G1 (US-D00.37/.48): the line's unit; absent is the stock unit. */
  unit?: string | null;
  /**
   * D00 G1 re-cut (v2 point 7): the FACTOR of the line's unit, its stamp (`unitNum`/`unitDen` stock units per one).
   * Absent is the unit's live factor (a new line, a fill). Given, the price is resolved for exactly this triple: a
   * price row in this unit belongs to the live factor, so a stamp that differs from it is refused
   * `unit_factor_changed`; a price per stock unit is converted with the stamped factor.
   */
  unitNum?: number | null;
  unitDen?: number | null;
  /** G1 (row preis-qty): the line's quantity in thousandths of its unit, for a break; absent is one unit. */
  quantityMilli?: number | null;
  /** G1 (row ort-price-site): the warehouse the line ships from, for a site-scoped list. */
  warehouseId?: string | null;
  /** G1 (row preis-credit): an unlinked return line, which takes the item's credit price under `items.price.credit` = `own`. */
  forCredit?: boolean;
}

/**
 * An instant whose clock time and offset are real: hours 00 to 23, minutes and seconds 00 to 59, an offset within
 * +-18:00 (critic r5 M2). `Date.parse` alone answers NaN for most impossible times, but not all engines agree on
 * the edges (`T24:00`), so the fields are read.
 */
function isRealInstant(value: string): boolean {
  const m = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|([+-])(\d{2}):?(\d{2}))$/.exec(value);
  if (m === null || Number.isNaN(Date.parse(value))) return false;
  const [, hh, mi, ss, zone, , oh, om] = m;
  if (Number(hh) > 23 || Number(mi) > 59 || (ss !== undefined && Number(ss) > 59)) return false;
  if (zone !== 'Z' && (Number(oh) > 18 || Number(om) > 59)) return false;
  return true;
}

/** G1: the item fields the resolver reads beyond today's (each read only when its column exists in this book). */
export interface ItemG1Fields extends ItemPriceFields {
  unit: string | null;
  price_group?: string | null;
  credit_price_minor?: number | null;
  kit_discount_bp?: number | null;
}

/** What the resolver answers inside the engine: today's keys plus the row and the G1 detail for a line stamp. */
export type ResolvedPrice = {
  priceMinor: number;
  currency: string;
  source: 'contact' | 'segment' | 'site' | 'base' | 'credit';
  priceListId?: string;
  /** G1: the row that answered (item or group row), stamped on the line as `price_row_id` (R1). */
  priceRowId?: string;
  /** G1: the price came from a group row. */
  viaGroup?: boolean;
  /** G1 (row preis-adjust): the rule applied after the base, in the order applied, shown on the line. */
  adjustments?: PriceAdjustment[];
  /** G1 (row preis-kit): the base was the set's component sum. */
  kit?: boolean;
  /** Source `segment`: the segment whose list won, the rule that chose it, and the segment lists that lost. */
  segment?: string;
  segmentRule?: SegmentOrder;
  competing?: CompetingPrice[];
  /** D00 G1 re-cut: the price with the priced unit it is a price of (the triple the line must be stamped in). */
  unitPrice: UnitPrice;
  /** D04.1: how the price came about. Only under `opts.trail` (`price_explain`), so no other caller sees a new key. */
  trail?: PriceTrail;
};

/**
 * D04.1: what the resolver read on its way to an answer, in its own figures. `priceExplain.ts` puts it into words and
 * works out nothing itself. A unit of `null` is an item without a stock unit.
 */
export interface PriceTrail {
  /** The book day the question was priced on. */
  day: string;
  /** The item's own price (or its credit price) as it is stored, and the unit it is stated in: read, or built upon. */
  own?: { minor: number; unit: string | null };
  /** A set priced by its parts: their sum, the set discount in basis points, and what is left. Per the stock unit. */
  kit?: { sumMinor: number; discountBp: number; minor: number };
  /** The price that counted, before it was put into the unit of the line. */
  stated: { minor: number; unit: string | null };
}

/** The rules of `items.price.segment_order` (D172): how a customer in several priced segments is priced. */
export const SEGMENT_ORDERS = ['contact_order', 'lowest_price'] as const;
export type SegmentOrder = (typeof SEGMENT_ORDERS)[number];

/** A segment list that would have priced the line too: its price, or why it could not state one. */
export type CompetingPrice = { priceListId: string; segment: string } & ({ priceMinor: number; currency: string } | { error: string });

/** G1 (row preis-adjust): one stated rule applied after the base price, as the line shows it. */
export type PriceAdjustment =
  | { kind: 'amount'; amountMinor: number; baseMinor: number; priceMinor: number }
  | { kind: 'percent'; bp: number; baseMinor: number; priceMinor: number };

/**
 * THE RESOLVER, detailed (the line filler reads this; the verb answers `resolvePrice`). Precedence:
 * credit (G1, an unlinked return under `items.price.credit` = `own`) -> contact -> segment (`pickSegment`) -> site (G1) -> base.
 * Within a level the item's own rows win over its price group's rows (G1); the picker above decides validity, unit
 * and break. A price in another unit than the line is converted exactly or refused `unit_conversion_inexact` (R4).
 */
/**
 * `opts.ignoreArchived` (security review 20.12.2026, P1): the price outcome check (`priceGuard.ts`) compares what an
 * item sells at whether or not it is archived, so a price changed while archived never comes back changed unseen.
 * Internal only: no verb passes it. `opts.segments` prices as a customer of exactly these segments with no list of its
 * own (the guard probes a segment list that way, whoever is in it today); `opts.ignoreSegments` leaves the segment
 * level out, which is what every price was before segment lists reached a customer (`./segmentEffects.ts`);
 * `opts.ignoreContactLists` leaves the customer's own lists out, and `opts.waitingSegments` counts the waiting rows of
 * the segment lists as accepted (`./customerPriceGuard.ts`). `opts.trail` adds how the price came about to the answer
 * (`./priceExplain.ts`, D04.1); it changes no figure. `opts.onlyList` asks one list alone (D04.1: which list of a level
 * refuses): its price, its refusal, or `no_price_row` when it has no row for the line.
 */
export function resolvePriceDetailed(
  ctx: WorkspaceContext,
  input: ResolvePriceInput,
  opts: { ignoreArchived?: boolean; segments?: readonly string[]; ignoreSegments?: boolean; ignoreContactLists?: boolean; waitingSegments?: boolean; trail?: boolean; onlyList?: { id: string; level: 'segment' | 'site' } } = {},
): Result {
  const item = ctx.store.db.prepare('SELECT * FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.itemId) as
    | (ItemG1Fields & { id: string })
    | undefined;
  if (item === undefined) return err('not_found', { itemId: input.itemId });
  // Agents must not quote dead SKUs (spec §2, US-D00.4 error case).
  if (item.archived === 1 && opts.ignoreArchived !== true) return err('item_archived', { itemId: input.itemId });

  // `at` decides which stored price is quoted, so a malformed one is refused rather than compared
  // (see the header: '16.07.2026' silently fell back to base, 'heute' silently won the future).
  // Absent means today on the BOOK's calendar (`time.zone`, D172; `UTC` keeps the old cut; sales-book-day,
  // 09.12.2026), never the UTC day of the clock; both paths normalise to the bare day so the comparison is total.
  // A given instant is cut on the same calendar (critic r1 F1): `2026-12-31T23:30:00Z` is 01.01.2027 in a Zurich
  // book, exactly what an omitted `at` answers at that moment. A bare day stays as written. An instant without an
  // offset would be read in the HOST's zone by Date.parse, neither UTC nor the book's, so it is refused (as A12 does).
  const given = typeof input.at === 'string' && input.at.length > 0 ? input.at : null;
  if (given !== null && !isValidRateDate(given)) return err('invalid_input', { field: 'at' });
  if (given !== null && given.length > 10 && !INSTANT_WITH_OFFSET.test(given)) {
    return err('invalid_input', { field: 'at', reason: 'instant_without_offset' });
  }
  // Critic r5 M2 (closed with engine-book-day): a time or an offset that is no time (`T99:99Z`, `+99:99`) is refused,
  // never read as its written day.
  if (given !== null && given.length > 10 && !isRealInstant(given)) {
    return err('invalid_input', { field: 'at', reason: 'not_an_instant' });
  }
  const at = given !== null ? (given.length > 10 ? documentDayOf(ctx, given) : toIsoDay(given)) : bookToday(ctx);
  const contactId = typeof input.contactId === 'string' && input.contactId.length > 0 ? input.contactId : null;

  // G1: the line's unit and factor. The stock unit (or none named) is 1/1, exactly today.
  const asked = typeof input.unit === 'string' && input.unit.length > 0 ? unitSaid(input.unit, item.unit) : null;
  const named = asked === item.unit ? null : asked;
  let lineFactor: UnitFactor = { num: 1, den: 1 };
  // D00 G1 re-cut (v2 point 7): the resolver takes the TRIPLE. `stale` is a stamp whose factor is not the unit's live
  // one (the factor changed after the line was written): a price stated in that unit is a price of the live factor and
  // is never offered for it (`unit_factor_changed`); a price per stock unit converts with the stamped factor.
  let stale = false;
  if (named !== null) {
    if (!unitsOn(ctx)) return err('setting_off', { setting: 'items.units', field: 'unit' });
    const f = unitFactor(ctx, input.itemId, named, { at });
    if (f === undefined) return err('unit_factor_invalid', { itemId: input.itemId, unit: named });
    lineFactor = f;
    const sn = input.unitNum;
    const sd = input.unitDen;
    if (sn !== undefined && sn !== null && sd !== undefined && sd !== null) {
      if (!Number.isSafeInteger(sn) || !Number.isSafeInteger(sd) || sn <= 0 || sd <= 0) {
        return err('unit_factor_invalid', { itemId: input.itemId, unit: named, unitNum: sn, unitDen: sd });
      }
      if (sn !== f.num || sd !== f.den) {
        stale = true;
        lineFactor = { num: sn, den: sd };
      }
    }
  }
  /** The refusal of a price stated in the line's unit for a stamp whose factor changed (rule 7). */
  const factorChanged = (): Result =>
    err('unit_factor_changed', {
      itemId: input.itemId,
      unit: named,
      stamped: { num: lineFactor.num, den: lineFactor.den },
      live: unitFactor(ctx, input.itemId, named, { at }),
      reason: 'the item prices this unit for its new factor: re-stamp the line to take the new factor and its price',
    });
  /** The answer, with the priced unit it is a price of (the triple). */
  const priced = (body: Omit<ResolvedPrice, 'unitPrice' | 'trail'>, trail: () => Omit<PriceTrail, 'day'>): Result =>
    ok({
      ...body,
      unitPrice: unitPriceFor(body.priceMinor, named ?? item.unit ?? null, lineFactor.num, lineFactor.den),
      ...(opts.trail === true ? { trail: { day: at, ...trail() } } : {}),
    });
  const quantityMilli =
    typeof input.quantityMilli === 'number' && Number.isInteger(input.quantityMilli) && input.quantityMilli > 0 ? input.quantityMilli : 1000;
  const terms: PickTerms = { at, lineUnit: named, lineFactor, quantityMilli };

  /** A price stated per `fromUnit` (null: stock) as a price per the line's unit, exactly, else the refusal. */
  const inLineUnit = (priceMinor: number, fromUnit: string | null, currency: string): Result<{ price: number }> => {
    if (stale && fromUnit !== null && fromUnit === named) return factorChanged() as Result<never>;
    if ((fromUnit ?? null) === named || (fromUnit === item.unit && named === null)) return ok({ price: priceMinor });
    const from = fromUnit === null || fromUnit === item.unit ? { num: 1, den: 1 } : unitFactor(ctx, input.itemId, fromUnit, { at });
    if (from === undefined) return err('unit_factor_invalid', { itemId: input.itemId, unit: fromUnit });
    const price = convertUnitPrice(priceMinor, from, lineFactor);
    if (price === null) {
      return err('unit_conversion_inexact', {
        itemId: input.itemId,
        unit: named ?? item.unit,
        fromUnit: fromUnit ?? item.unit,
        priceMinor,
        currency,
        reason: 'the converted unit price is not a whole Rappen: add a price row in this unit',
      });
    }
    return ok({ price });
  };

  // The base: the item's own sales price per its `unit_price` pointer's unit; a set under kit_mode sum or
  // sum_discounted prices at the sum of its components instead, per its stock unit (row preis-kit).
  const kit = kitBase(ctx, item, at);
  if (kit !== undefined && !kit.ok) return kit;
  const basePriceUnit = kit !== undefined ? null : priceUnitOf(ctx, input.itemId);
  const baseMinor = kit !== undefined ? (kit as unknown as { price: number }).price : item.default_unit_price_minor;
  // Critic F4: the currency the base is stated in (the item's, as the base answer below labels it).
  const baseCurrency = item.currency;
  /** D04.1: the base as the trail tells it. */
  const baseTrail = (): Pick<PriceTrail, 'own' | 'kit'> => {
    if (kit === undefined) return { own: { minor: baseMinor, unit: basePriceUnit } };
    const k = kit as unknown as { sum: number; discountBp: number };
    return { kit: { sumMinor: k.sum, discountBp: k.discountBp, minor: baseMinor } };
  };

  /** The base price stated per `rowUnit` (null: the stock unit), exactly, else the refusal (R4). */
  const baseIn = (rowUnit: string | null): Result<{ price: number }> => {
    if (stale && basePriceUnit !== null && basePriceUnit === named) return factorChanged() as Result<never>;
    if (rowUnit === named) return inLineUnit(baseMinor, basePriceUnit, item.currency);
    const from = basePriceUnit === null || basePriceUnit === item.unit ? { num: 1, den: 1 } : unitFactor(ctx, input.itemId, basePriceUnit, { at });
    const to = rowUnit === null ? { num: 1, den: 1 } : unitFactor(ctx, input.itemId, rowUnit, { at });
    const p = from === undefined || to === undefined ? null : convertUnitPrice(baseMinor, from, to);
    return p === null ? err('unit_conversion_inexact', { itemId: input.itemId, unit: rowUnit ?? item.unit }) : ok({ price: p });
  };

  /** One level: the item's rows, else its group's rows. */
  const level = (listIds: string[], source: ResolvedPrice['source']): Result | undefined => {
    const waitingToo = source === 'segment' && opts.waitingSegments === true;
    const ownRows = candidates(ctx, input.itemId, 'price_list_item', 'item_id', input.itemId, listIds, at, waitingToo);
    // Rule 7: a level that prices the stamped unit by name prices it for the live factor: the stale line is blocked.
    if (stale && ownRows.some((r) => r.unit === named)) return factorChanged();
    const own = pick(ctx, input.itemId, ownRows, terms);
    let hit: Candidate | undefined = own;
    let viaGroup = false;
    if (hit === undefined && typeof item.price_group === 'string' && item.price_group.length > 0) {
      const groupRows = candidates(ctx, input.itemId, 'price_list_group_price', 'price_group', item.price_group, listIds, at, waitingToo);
      if (stale && groupRows.some((r) => r.unit === named)) return factorChanged();
      hit = pick(ctx, input.itemId, groupRows, terms);
      viaGroup = hit !== undefined;
    }
    if (hit === undefined) return undefined;
    // Under the trail a refusal names the list it comes from, as an answer does.
    const listId = hit.price_list_id;
    const refused = (res: Result): Result => (opts.trail === true ? ({ ...res, priceListId: listId } as Result) : res);
    let priceInRowUnit: number;
    let adjustment: PriceAdjustment | undefined;
    // Critic F4: the answer carries the currency of the price it actually used. A fixed price is in the row's
    // currency; a percent of the base is in the base's (the item's) currency; an amount added to the base must be in
    // the base's currency too, else it is refused (never converted, never relabelled).
    let currency = hit.currency;
    if (hit.price_minor !== null) {
      priceInRowUnit = hit.price_minor;
    } else {
      currency = baseCurrency;
      if ((hit.adjust_bp === null || hit.adjust_bp === undefined) && hit.currency !== baseCurrency) {
        return refused(err('currency_mismatch', {
          itemId: input.itemId,
          priceRowId: hit.id,
          priceCurrency: hit.currency,
          baseCurrency,
          reason: 'an amount off the base must be in the base price currency; it is never converted',
        }));
      }
      // An amount off the base, or a percent of it: the base in the row's unit (exact, R4), then the stated rule.
      const baseInRow = baseIn(hit.unit);
      if (!baseInRow.ok) return refused(baseInRow);
      const b = (baseInRow as unknown as { price: number }).price;
      if (hit.adjust_bp !== null && hit.adjust_bp !== undefined) {
        const p = applyBp(b, hit.adjust_bp);
        if (p === null) return refused(err('invalid_price', { itemId: input.itemId, priceRowId: hit.id, reason: 'the percent takes the price out of range' }));
        priceInRowUnit = p;
        adjustment = { kind: 'percent', bp: hit.adjust_bp, baseMinor: b, priceMinor: p };
      } else {
        priceInRowUnit = b + (hit.adjust_minor as number);
        adjustment = { kind: 'amount', amountMinor: hit.adjust_minor as number, baseMinor: b, priceMinor: priceInRowUnit };
      }
      if (priceInRowUnit < 0) return refused(err('invalid_price', { itemId: input.itemId, priceRowId: hit.id, reason: 'the adjustment takes the price below zero' }));
    }
    const converted = inLineUnit(priceInRowUnit, hit.unit, currency);
    if (!converted.ok) return refused(converted);
    return priced({
      priceMinor: (converted as unknown as { price: number }).price,
      currency,
      source,
      priceListId: hit.price_list_id,
      priceRowId: hit.id,
      ...(viaGroup ? { viaGroup: true } : {}),
      ...(adjustment !== undefined ? { adjustments: [adjustment] } : {}),
    }, () => ({ ...(adjustment !== undefined ? baseTrail() : {}), stated: { minor: priceInRowUnit, unit: hit.unit ?? item.unit } }));
  };

  // G1 (row preis-credit): an unlinked return takes the credit price when the book asks for it and the item has one.
  if (input.forCredit === true && getSetting<string>(ctx, 'items.price.credit') === 'own' && typeof item.credit_price_minor === 'number') {
    const converted = inLineUnit(item.credit_price_minor, priceUnitOf(ctx, input.itemId), item.currency);
    if (!converted.ok) return converted;
    return priced({ priceMinor: (converted as unknown as { price: number }).price, currency: item.currency, source: 'credit' }, () => {
      const own = { minor: item.credit_price_minor as number, unit: priceUnitOf(ctx, input.itemId) };
      return { own, stated: own };
    });
  }

  if (opts.onlyList !== undefined) return level([opts.onlyList.id], opts.onlyList.level) ?? err('no_price_row', { priceListId: opts.onlyList.id });

  if (contactId !== null && opts.ignoreContactLists !== true) {
    // Contact scope: the contact's own lists win over everything.
    const contactLists = listsOfContact(ctx, contactId);
    const contactHit = level(contactLists, 'contact');
    if (contactHit !== undefined) return contactHit;
  }

  // Segment scope: the lists of the segments the customer is in, each asked on its own.
  const segments = opts.ignoreSegments === true ? [] : opts.segments ?? (contactId !== null ? segmentsOfContact(ctx, contactId) : []);
  const segmentHit = pickSegment(ctx, listsOfSegments(ctx, segments), (listId) => level([listId], 'segment'));
  if (segmentHit !== undefined) return segmentHit;

  // G1 (row ort-price-site): the list of the warehouse the line ships from, after the contact, before the base.
  const warehouseId = typeof input.warehouseId === 'string' && input.warehouseId.length > 0 ? input.warehouseId : null;
  if (warehouseId !== null && siteScopeOn(ctx)) {
    const siteLists = listsOfWarehouse(ctx, warehouseId);
    const siteHit = level(siteLists, 'site');
    if (siteHit !== undefined) return siteHit;
  }

  // Base: the item's own sales price, always defined (stated per the `unit_price` pointer's unit, G1), or a set's
  // component sum under kit_mode (row preis-kit).
  const base = inLineUnit(baseMinor, basePriceUnit, item.currency);
  if (!base.ok) return base;
  return priced({ priceMinor: (base as unknown as { price: number }).price, currency: item.currency, source: 'base', ...(kit !== undefined ? { kit: true } : {}) }, () => ({
    ...baseTrail(),
    stated: { minor: baseMinor, unit: basePriceUnit ?? item.unit },
  }));
}

/**
 * One price out of the segment lists that price the line. `contact_order` (default): the first one in the order of the
 * segments on the contact, a refusal included (a list that cannot state its price exactly is never skipped for the
 * next). `lowest_price`: the lowest amount, a tie going to the earlier segment. Amounts of two currencies are never
 * compared: only lists in the currency of the first list compete, and a list that states no price refuses the line,
 * because the lowest price is then unknown. The answer names the rule and every list that lost.
 */
function pickSegment(ctx: WorkspaceContext, lists: readonly SegmentList[], priceIn: (priceListId: string) => Result | undefined): Result | undefined {
  const answers: { list: SegmentList; res: Result }[] = [];
  for (const list of lists) {
    const res = priceIn(list.priceListId);
    if (res !== undefined) answers.push({ list, res });
  }
  let won = answers[0];
  if (won === undefined) return undefined;
  const rule = getSetting<SegmentOrder>(ctx, 'items.price.segment_order');
  const of = (r: Result): { priceMinor: number; currency: string } => r as unknown as { priceMinor: number; currency: string };
  if (rule === 'lowest_price') {
    const refused = answers.find((a) => !a.res.ok);
    if (refused !== undefined) won = refused;
    else {
      const currency = of(won.res).currency;
      for (const a of answers) if (of(a.res).currency === currency && of(a.res).priceMinor < of(won.res).priceMinor) won = a;
    }
  }
  if (!won.res.ok) return { ...won.res, priceListId: won.list.priceListId, segment: won.list.segment };
  const lost = answers.filter((a) => a !== won);
  return {
    ...won.res,
    segment: won.list.segment,
    ...(lost.length === 0
      ? {}
      : {
          segmentRule: rule,
          competing: lost.map(({ list, res }): CompetingPrice => ({
            priceListId: list.priceListId,
            segment: list.segment,
            ...(res.ok ? { priceMinor: of(res).priceMinor, currency: of(res).currency } : { error: (res as unknown as { error: string }).error }),
          })),
        }),
  };
}

/**
 * `price_resolve`: the resolver as the verb answers it. Today's keys always (`priceMinor`, `currency`, `source`,
 * `priceListId` on a list hit); the G1 detail (`priceRowId`, `viaGroup`, `unit`) only when the call asked a G1
 * question or a G1 row answered, so a book with no unit or price rule sees exactly today's shape (US-D00.66).
 */
export function resolvePrice(ctx: WorkspaceContext, input: ResolvePriceInput): Result {
  return shapePrice(input, resolvePriceDetailed(ctx, input));
}

/** The shape of the verb's answer, one copy for the base price here and for the door (`chargedPrice.ts`, D04.4b). */
export function shapePrice(input: ResolvePriceInput, res: Result): Result {
  if (!res.ok) return res;
  const r = res as unknown as ResolvedPrice;
  const askedG1 =
    (typeof input.unit === 'string' && input.unit.length > 0) ||
    typeof input.quantityMilli === 'number' ||
    (typeof input.warehouseId === 'string' && input.warehouseId.length > 0) ||
    input.forCredit === true ||
    r.viaGroup === true ||
    r.kit === true ||
    r.source === 'site' ||
    r.source === 'credit';
  const out: Record<string, unknown> = { priceMinor: r.priceMinor, currency: r.currency, source: r.source };
  if (r.priceListId !== undefined) out.priceListId = r.priceListId;
  if (r.segment !== undefined) out.segment = r.segment;
  if (r.competing !== undefined) {
    out.segmentRule = r.segmentRule;
    out.competing = r.competing;
  }
  if (askedG1) {
    if (r.priceRowId !== undefined) out.priceRowId = r.priceRowId;
    if (r.viaGroup === true) out.viaGroup = true;
    if (r.adjustments !== undefined) out.adjustments = r.adjustments;
    if (r.kit === true) out.kit = true;
    if (typeof input.unit === 'string' && input.unit.length > 0) out.unit = input.unit;
  }
  return ok(out);
}
