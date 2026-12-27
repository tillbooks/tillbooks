/**
 * D00 G1 (US-D00.48, row preis-approve; security review 20.12.2026, S1 and S2): THE ONE OUTCOME CHECK of an item
 * write under `items.price.approval`.
 *
 * A price row is not the only thing that decides what an item sells for. A unit's factor converts every price
 * stated in that unit, the pointers say which unit the head price is stated in, the stock unit is the 1/1 every
 * factor is measured against, the price group picks a list's group rows, the credit price prices a return, a set's
 * components and kit discount make its price. Enumerating those paths lost twice (the review found a sibling in
 * every per-path check), so the rule is checked on its OUTCOME instead: while the setting is `by_other`, every
 * write to an item, its units, its components or a company conversion runs through `guardItemPrices`, which, in the
 * same transaction, resolves every price the affected items can be sold at BEFORE and AFTER the write (each unit it
 * knows, for each list scope that can price it, on each day and quantity break a row starts at, and as a credit)
 * and refuses `price_change_needs_approval` when any price that resolved before resolves to another amount after.
 * The write is rolled back. Nothing waits for another person yet: the pending head-price, factor and group request is
 * the approval engine's open story (A44, US-A44.149), so the strict refusal stands in G1 (v4.6, ruling 2), and the
 * refusal's hint names the one way the change can be made today. Approval is off by default, so no one-person book
 * is touched. Settings that move prices without an item write (`items.price.kit_mode`, `items.price.credit`,
 * `items.units`) are outside this guard and recorded on the same story.
 *
 * Every probe is compared value to value (P1): the resolver reads an archived item as it would sell, and a probe
 * that resolves on one side only is a change. A unit the item did not know before is not probed (a new unit is a new
 * price, not a moved one). Beside it a field backstop compares the stored values a price is made of. The fan-out is
 * bounded (P2): only the rows of the affected items and their groups give days, breaks and scopes, and more probes
 * than `PRICE_GUARD_MAX_PROBES` refuse the write (fail closed). Off (`off`, the default, D278): the write runs as it is, nothing
 * is resolved, byte for byte today. `test/masterdata/price-row-chokepoint.test.mjs` walks the source and fails any
 * writer of `item`, `item_unit`, `unit_conversion` or `item_component` that does not run inside this function.
 */

import type { WorkspaceContext } from '../context.js';
import { err, type Result } from '../result.js';
import { priceApprovalOn } from './priceRowStore.js';
import { chargedPrice } from './chargedPrice.js';
import { STANDARD_CONVERSIONS, companyUnitsOn, unitChangeDays, unitChanges } from './itemUnits.js';
import { bookToday } from './documentNumbering.js';
import { nextDay } from './priceSteps.js';

/** Which items a write can move: named items, and every item whose stock unit is one side of a company pair. */
export interface PriceGuardScope {
  itemIds?: readonly string[];
  /** A company conversion: the two units of the pair. */
  pairUnits?: readonly [string, string];
  /** Items the write brings into a price (a set's new components): the days their units change on are asked too. */
  partIds?: readonly string[];
}

class PriceMoved extends Error {
  constructor(
    readonly detail: Record<string, unknown>,
    readonly reason: string,
  ) {
    super('price_change_needs_approval');
  }
}

/** The items in scope, and every set that holds one of them as a component (its price is their sum). */
function affectedItems(ctx: WorkspaceContext, scope: PriceGuardScope): string[] {
  const ws = ctx.workspaceId;
  const out = new Set<string>(scope.itemIds ?? []);
  if (scope.pairUnits !== undefined) {
    const rows = ctx.store.db.prepare('SELECT id FROM item WHERE workspace_id = ? AND unit IN (?, ?) ORDER BY id').all(ws, scope.pairUnits[0], scope.pairUnits[1]) as { id: string }[];
    for (const r of rows) out.add(r.id);
  }
  const parents = ctx.store.db.prepare('SELECT DISTINCT set_item_id AS id FROM item_component WHERE workspace_id = ? AND component_item_id = ?');
  let frontier = [...out];
  for (let depth = 0; depth < 8 && frontier.length > 0; depth += 1) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const p of parents.all(ws, id) as { id: string }[]) {
        if (!out.has(p.id)) {
          out.add(p.id);
          next.push(p.id);
        }
      }
    }
    frontier = next;
  }
  return [...out].sort();
}

/** Every unit an item can be sold in: the stock unit, its own units, its pointers, its rows' units, the conversions. */
export function unitsOf(ctx: WorkspaceContext, itemId: string): (string | null)[] {
  const ws = ctx.workspaceId;
  const head = ctx.store.db.prepare('SELECT * FROM item WHERE workspace_id = ? AND id = ?').get(ws, itemId) as Record<string, unknown> | undefined;
  if (head === undefined) return [];
  const stock = typeof head.unit === 'string' && head.unit.length > 0 ? head.unit : null;
  const units = new Set<string | null>([stock]);
  const add = (u: unknown): void => {
    if (typeof u === 'string' && u.length > 0) units.add(u);
  };
  for (const p of ['unit_sales', 'unit_price', 'unit_purchase', 'unit_ship']) add(head[p]);
  for (const r of ctx.store.db.prepare('SELECT unit FROM item_unit WHERE workspace_id = ? AND item_id = ?').all(ws, itemId) as { unit: string }[]) add(r.unit);
  for (const r of ctx.store.db.prepare('SELECT DISTINCT unit FROM price_list_item WHERE workspace_id = ? AND item_id = ?').all(ws, itemId) as { unit: string | null }[]) add(r.unit);
  if (typeof head.price_group === 'string' && head.price_group.length > 0) {
    for (const r of ctx.store.db.prepare('SELECT DISTINCT unit FROM price_list_group_price WHERE workspace_id = ? AND price_group = ?').all(ws, head.price_group) as { unit: string | null }[]) add(r.unit);
  }
  if (stock !== null) {
    if (companyUnitsOn(ctx)) {
      for (const r of ctx.store.db.prepare('SELECT from_unit, to_unit FROM unit_conversion WHERE workspace_id = ? AND (from_unit = ? OR to_unit = ?)').all(ws, stock, stock) as { from_unit: string; to_unit: string }[]) {
        add(r.from_unit === stock ? r.to_unit : r.from_unit);
      }
    }
    for (const c of STANDARD_CONVERSIONS) if (c.to === stock) add(c.from);
  }
  return [...units];
}

/** The lists that hold a row of the affected items or of their price groups (the only lists that can price them). */
function listsOf(ctx: WorkspaceContext, itemIds: readonly string[]): { rows: PriceRowLite[]; listIds: string[] } {
  const ws = ctx.workspaceId;
  const rows: PriceRowLite[] = [];
  const byItem = ctx.store.db.prepare('SELECT price_list_id, valid_from, valid_to, min_qty_milli FROM price_list_item WHERE workspace_id = ? AND item_id = ?');
  const groupOf = ctx.store.db.prepare('SELECT price_group FROM item WHERE workspace_id = ? AND id = ?');
  const byGroup = ctx.store.db.prepare('SELECT price_list_id, valid_from, valid_to, min_qty_milli FROM price_list_group_price WHERE workspace_id = ? AND price_group = ?');
  const groups = new Set<string>();
  for (const id of itemIds) {
    rows.push(...(byItem.all(ws, id) as PriceRowLite[]));
    const g = (groupOf.get(ws, id) as { price_group: string | null } | undefined)?.price_group;
    if (typeof g === 'string' && g.length > 0) groups.add(g);
  }
  for (const g of groups) rows.push(...(byGroup.all(ws, g) as PriceRowLite[]));
  return { rows, listIds: [...new Set(rows.map((r) => r.price_list_id))].sort() };
}

interface PriceRowLite {
  price_list_id: string;
  valid_from: string;
  valid_to: string | null;
  min_qty_milli: number | null;
}

/** A scope a price can be asked in: no customer, a customer, a segment (whoever is in it), a warehouse. */
interface ProbeScope {
  contactId?: string;
  segment?: string;
  warehouseId?: string;
}

/**
 * The scopes of those lists: none, each list's contact, each list's segment, each list's site. A segment is probed as
 * itself, not through one of its customers: a customer may have a list of their own, or an earlier segment, and then
 * the probe would never reach the list. Each list holding its own price, every order of them holds too.
 */
function scopesOf(ctx: WorkspaceContext, listIds: readonly string[]): ProbeScope[] {
  const scopes = new Map<string, ProbeScope>([['', {}]]);
  const list = ctx.store.db.prepare('SELECT contact_id, segment, warehouse_id FROM price_list WHERE workspace_id = ? AND id = ?');
  for (const id of listIds) {
    const l = list.get(ctx.workspaceId, id) as { contact_id: string | null; segment: string | null; warehouse_id: string | null } | undefined;
    if (l === undefined) continue;
    if (l.contact_id !== null) scopes.set(`c:${l.contact_id}`, { contactId: l.contact_id });
    if (l.segment !== null) scopes.set(`s:${l.segment}`, { segment: l.segment });
    if (l.warehouse_id !== null) scopes.set(`w:${l.warehouse_id}`, { warehouseId: l.warehouse_id });
  }
  return [...scopes.values()];
}

/** The days a price of those rows and items can change on from today (a start, the day after an end, a unit's change), and their breaks. */
function daysAndBreaks(ctx: WorkspaceContext, rows: readonly PriceRowLite[], itemIds: readonly string[]): { days: string[]; breaks: number[] } {
  const today = bookToday(ctx);
  const days = new Set<string>([today, ...itemIds.flatMap((id) => unitChangeDays(ctx, id)).filter((d) => d > today)]);
  const breaks = new Set<number>([1000]);
  for (const r of rows) {
    if (r.valid_from > today) days.add(r.valid_from);
    if (r.valid_to !== null && r.valid_to >= today) days.add(nextDay(r.valid_to));
    if (typeof r.min_qty_milli === 'number' && r.min_qty_milli > 0) breaks.add(r.min_qty_milli);
  }
  return { days: [...days].sort(), breaks: [...breaks].sort((x, y) => x - y) };
}

interface Probe {
  itemId: string;
  unit: string | null;
  contactId?: string;
  segment?: string;
  warehouseId?: string;
  at: string;
  quantityMilli: number;
  forCredit: boolean;
}

/**
 * The most probes one write resolves (twice) inside the write lock (P2). Above it the check does not run unbounded:
 * it fails closed, refused like a moved price. A constant on purpose, not a setting (v4.6, ruling 2): it is a safety
 * bound on the work one write does under the lock, not a behaviour choice (D172 covers choices, not safety caps).
 */
export const PRICE_GUARD_MAX_PROBES = 4000;

/** What the refusal tells the person: the truth of today, never a list row (a list row never changes the head price). */
export const PRICE_GUARD_HINT =
  'with items.price.approval = by_other an item\'s own prices, unit factors and price group do not change yet: a person who may change settings switches the approval off for the change';

/** How many probes the affected items take, without building them. */
function probeCount(ctx: WorkspaceContext, itemIds: readonly string[], scopes: number, days: number, breaks: number): number {
  let units = 0;
  for (const id of itemIds) units += unitsOf(ctx, id).length;
  return units * scopes * days * breaks * 2;
}

/** The probes of the affected items, as they stand before the write. */
function probesOf(ctx: WorkspaceContext, itemIds: readonly string[], scopes: readonly ProbeScope[], days: readonly string[], breaks: readonly number[]): Probe[] {
  const out: Probe[] = [];
  for (const itemId of itemIds) {
    for (const unit of unitsOf(ctx, itemId)) {
      for (const scope of scopes) {
        for (const at of days) {
          for (const quantityMilli of breaks) {
            for (const forCredit of [false, true]) out.push({ itemId, unit, ...scope, at, quantityMilli, forCredit });
          }
        }
      }
    }
  }
  return out;
}

/** What a probe resolves to, archived or not (P1): a price, or the refusal's code. Compared value to value. */
function priceOf(ctx: WorkspaceContext, p: Probe): string {
  const r = chargedPrice(
    ctx,
    {
      itemId: p.itemId,
      ...(p.unit !== null ? { unit: p.unit } : {}),
      ...(p.contactId !== undefined ? { contactId: p.contactId } : {}),
      ...(p.warehouseId !== undefined ? { warehouseId: p.warehouseId } : {}),
      at: p.at,
      quantityMilli: p.quantityMilli,
      ...(p.forCredit ? { forCredit: true } : {}),
    },
    { ignoreArchived: true, ...(p.segment !== undefined ? { segments: [p.segment] } : {}) },
  );
  if (!r.ok) return `refused ${(r as unknown as { error: string }).error}`;
  const v = r as unknown as { priceMinor: number; currency: string };
  return `${v.priceMinor} ${v.currency}`;
}

/**
 * The backstop (P1): the stored values a price is made of, compared field by field whatever the resolver answers.
 * The head price and currency, the price group, the credit price, the kit discount of each affected item, the factor
 * of each unit row it has with its dated changes, and the company pair a conversion write names. A row that existed and changed or went is
 * a change; a new row is not (its prices are new, not moved).
 */
function priceFields(ctx: WorkspaceContext, itemIds: readonly string[], pair: readonly [string, string] | undefined): Map<string, string> {
  const ws = ctx.workspaceId;
  const out = new Map<string, string>();
  const head = ctx.store.db.prepare('SELECT default_unit_price_minor, currency, price_group, credit_price_minor, kit_discount_bp FROM item WHERE workspace_id = ? AND id = ?');
  const units = ctx.store.db.prepare('SELECT unit, num, den FROM item_unit WHERE workspace_id = ? AND item_id = ?');
  for (const id of itemIds) {
    const h = head.get(ws, id) as Record<string, unknown> | undefined;
    if (h !== undefined) for (const [k, v] of Object.entries(h)) out.set(`${id} ${k}`, String(v ?? ''));
    for (const u of units.all(ws, id) as { unit: string; num: number; den: number }[]) {
      // «gilt ab»: the whole history of the unit: a change planned for a later day moves a price as one of today does.
      out.set(`${id} unit ${u.unit}`, [`${u.num}/${u.den}`, ...unitChanges(ctx, id, u.unit).map((c) => `${c.validFrom} ${c.num}/${c.den}`)].join(', '));
    }
  }
  if (pair !== undefined) {
    const row = ctx.store.db
      .prepare('SELECT from_unit, to_unit, num, den FROM unit_conversion WHERE workspace_id = ? AND ((from_unit = ? AND to_unit = ?) OR (from_unit = ? AND to_unit = ?))')
      .get(ws, pair[0], pair[1], pair[1], pair[0]) as { from_unit: string; to_unit: string; num: number; den: number } | undefined;
    if (row !== undefined) out.set('pair', `${row.from_unit} ${row.num}/${row.den} ${row.to_unit}`);
  }
  return out;
}

/**
 * Run `write` under the outcome check. Approval off: `write()` itself, nothing else (no read, no cost). On: inside one
 * transaction, every probe must resolve to the same value after the write as before, and every stored price field
 * must hold, or the write is rolled back and refused; more probes than `cap` fail closed (P2).
 */
export function guardItemPrices<T extends Result>(ctx: WorkspaceContext, scope: PriceGuardScope, write: () => T, cap: number = PRICE_GUARD_MAX_PROBES): T | Result {
  if (!priceApprovalOn(ctx)) return write();
  const refuse = (detail: Record<string, unknown>, reason: string): Result =>
    // v4.6 (ruling 2): no change to an item's own price, unit factor or price group waits for another person yet (the
    // pending request is A44's open story US-A44.149), so the hint names the one way the change can be made today.
    err('price_change_needs_approval', { ...detail, setting: 'items.price.approval', reason, hint: PRICE_GUARD_HINT });
  try {
    return ctx.store.tx(() => {
      const items = affectedItems(ctx, scope);
      const { rows, listIds } = listsOf(ctx, items);
      const scopes = scopesOf(ctx, listIds);
      const { days, breaks } = daysAndBreaks(ctx, rows, [...items, ...(scope.partIds ?? [])]);
      const count = probeCount(ctx, items, scopes.length, days.length, breaks.length);
      if (count > cap) throw new PriceMoved({ items: items.length, probes: count, cap }, 'too many prices to compare in one write');
      const probes = probesOf(ctx, items, scopes, days, breaks);
      const before = probes.map((p) => priceOf(ctx, p));
      const fieldsBefore = priceFields(ctx, items, scope.pairUnits);
      const result = write();
      if (!result.ok) return result;
      const fieldsAfter = priceFields(ctx, items, scope.pairUnits);
      for (const [k, v] of fieldsBefore) {
        const now = fieldsAfter.get(k);
        if (now !== v) throw new PriceMoved({ field: k, before: v, after: now ?? null }, 'this change moves a value a price is made of');
      }
      for (const [i, p] of probes.entries()) {
        const after = priceOf(ctx, p);
        if (after !== before[i]) {
          throw new PriceMoved(
            { itemId: p.itemId, unit: p.unit, ...(p.contactId !== undefined ? { contactId: p.contactId } : {}), ...(p.segment !== undefined ? { segment: p.segment } : {}), ...(p.warehouseId !== undefined ? { warehouseId: p.warehouseId } : {}), at: p.at, quantityMilli: p.quantityMilli, ...(p.forCredit ? { forCredit: true } : {}), before: before[i], after },
            'this change moves a price the item sells at',
          );
        }
      }
      return result;
    });
  } catch (e) {
    if (!(e instanceof PriceMoved)) throw e;
    return refuse(e.detail, e.reason);
  }
}
