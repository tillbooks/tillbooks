/**
 * D00 US-D00.25: `item_history`, the read of the item master's one history (`itemHistoryLedger.ts` writes it). A price
 * view and a planning view are this list filtered by `group`; there is no second table. A pure read, tenant-scoped.
 *
 * A field is named as the item verbs name it (`default_unit_price_minor` is `defaultUnitPriceMinor`), derived from the
 * column, so a new column is readable without an edit here. A column without a group reads under `other`, and
 * `test/masterdata/item-history-census.test.mjs` fails until someone gives it one.
 */
import { ITEM_HISTORY_GROUPS } from './itemHistoryGroups.js';
import type { ItemHistoryGroup } from './itemHistoryGroups.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { ITEM_COSTS_CAPABILITY } from './itemStats.js';
import { itemHistoryColumns, itemHistoryRead } from './itemHistoryLedger.js';

export { ITEM_HISTORY_GROUPS };
export type { ItemHistoryGroup };

const GROUP_OF: ReadonlyMap<string, ItemHistoryGroup> = new Map(
  (Object.entries(ITEM_HISTORY_GROUPS) as [ItemHistoryGroup, readonly string[]][]).flatMap(([group, columns]) => columns.map((c) => [c, group] as const)),
);

export function itemHistoryGroupOf(column: string): ItemHistoryGroup {
  return GROUP_OF.get(column) ?? 'other';
}

/** The verbs' name of a column: camel case, and `sku` for `item_sku`. */
export function itemHistoryField(column: string): string {
  return column === 'item_sku' ? 'sku' : column.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/** The columns this caller may not see: the cost price without the item-cost right (`itemStats.ts`, US-D00.27). */
export function itemHistoryWithheld(ctx: WorkspaceContext): readonly string[] {
  return ctx.capabilities.assert(ITEM_COSTS_CAPABILITY).ok ? [] : ITEM_HISTORY_GROUPS.costs;
}

export type ItemHistoryValue = string | number | boolean | null;

export interface ItemHistoryEntry {
  id: string;
  /** Its place in the history: two changes of one moment still have an order. */
  seq: number;
  itemId: string;
  kind: 'created' | 'changed' | 'deleted';
  /** Null on `created` and `deleted`. */
  field: string | null;
  group: ItemHistoryGroup | null;
  oldValue: ItemHistoryValue;
  newValue: ItemHistoryValue;
  /** The currency an amount stood in, before and after; null where the value is no amount, or where a deleted item left none behind. */
  oldCurrency: string | null;
  newCurrency: string | null;
  /** The currency the old amount would stand in if it were put back now. */
  currencyNow: string | null;
  /** The main unit a quantity (the reorder point) counted in, before, after and if it were put back now; null where the value is no quantity. */
  oldUnit: string | null;
  newUnit: string | null;
  unitNow: string | null;
  /** Null: written outside every act (unattributed). */
  actor: string | null;
  at: string;
  verb: string | null;
  origin: string | null;
  originRef: string | null;
  /** Who drafted the Vorschlag whose release wrote this (`origin: release`). */
  proposedBy: string | null;
  changeSet: string;
  reason: string | null;
  /** The entry this one put back. */
  restores: string | null;
  /** Putting it back would change the item: the field does not hold the old value now, and can hold it. */
  restorable: boolean;
}

export type ItemHistoryOk = { entries: ItemHistoryEntry[]; nextBefore: string | null; withheld: string[] };

export interface ItemHistoryRow {
  id: string;
  seq: number;
  item_id: string;
  kind: ItemHistoryEntry['kind'];
  field: string | null;
  old_value: string | number | null;
  new_value: string | number | null;
  actor: string | null;
  at: string;
  verb: string | null;
  origin: string | null;
  origin_ref: string | null;
  change_set: string;
  reason: string | null;
  restores: string | null;
  proposed_by?: string | null;
}

/** The item's recorded columns as they read now, or undefined when the item is gone. */
export function itemHistoryNow(ctx: WorkspaceContext, itemId: string): Record<string, string | number | null> | undefined {
  const select = itemHistoryColumns(ctx.store.db).map((c) => `${itemHistoryRead(c.name, 'item')} AS "${c.name}"`);
  return ctx.store.db.prepare(`SELECT ${select.join(', ')} FROM item WHERE workspace_id = ? AND id = ?`).get(ctx.workspaceId, itemId) as
    | Record<string, string | number | null>
    | undefined;
}

/**
 * Could the item hold `value` in `column` again at all? No for a column no writer changes after the creation, and for a
 * category that was deleted since. What a writer may refuse today and accept tomorrow (stock on hand) stays its answer.
 */
export function itemHistoryCanHold(ctx: WorkspaceContext, column: string, value: string | number | null): boolean {
  if (column === 'variant_of_id') return false;
  if (column !== 'category_id' || value === null) return true;
  return ctx.store.db.prepare('SELECT 1 FROM item_category WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, value) !== undefined;
}

/** The columns that hold an amount in the item's own currency, its sales currency. */
const SALES_AMOUNTS: readonly string[] = ['default_unit_price_minor', 'credit_price_minor'];
/** The cost of an item is in the company's currency, whatever the item is sold in (US-D00.49). */
const COST_AMOUNTS: readonly string[] = ITEM_HISTORY_GROUPS.costs;

/** The currency an amount in `column` stands in now; null where it holds no amount. */
export function itemAmountCurrency(ctx: WorkspaceContext, column: string, sales: unknown): string | null {
  if (COST_AMOUNTS.includes(column)) return baseCurrencyOf(ctx);
  return SALES_AMOUNTS.includes(column) && typeof sales === 'string' ? sales : null;
}

/** The columns that count in the item's main unit. */
const QUANTITIES: readonly string[] = ITEM_HISTORY_GROUPS.planning;

/** The main unit a number in `column` counts in now; null where it counts none. */
export function itemQuantityUnit(column: string, unit: unknown): string | null {
  return QUANTITIES.includes(column) && typeof unit === 'string' ? unit : null;
}

/**
 * What `column` (the currency, the main unit) held before and after an entry: the item's own, walked back over its recorded changes. In a save that
 * changed it too, the old value is read with the old one and the new value with the new. The whole record is walked, never one page.
 */
function heldAround(ctx: WorkspaceContext, itemId: string, column: 'currency' | 'unit', today: unknown): (row: ItemHistoryRow) => [string | null, string | null] {
  type Move = Pick<ItemHistoryRow, 'seq' | 'change_set'> & { old_value: string | null; new_value: string | null };
  const moves = ctx.store.db
    .prepare(`SELECT seq, change_set, old_value, new_value FROM item_history WHERE workspace_id = ? AND item_id = ? AND kind = 'changed' AND field = ? ORDER BY seq`)
    .all(ctx.workspaceId, itemId, column) as Move[];
  return (row) => {
    const own = moves.filter((m) => m.change_set === row.change_set);
    if (own.length > 0) return [own[0]!.old_value, own.at(-1)!.new_value];
    const next = moves.find((m) => m.seq > row.seq);
    const held = next === undefined ? (typeof today === 'string' ? today : (moves.at(-1)?.new_value ?? null)) : next.old_value;
    return [held, held];
  };
}

type ReadWith = Pick<ItemHistoryEntry, 'oldCurrency' | 'newCurrency' | 'currencyNow' | 'oldUnit' | 'newUnit' | 'unitNow'>;
/** The currency or the unit the two values of an entry are read with, then and now. */
function readWith(ctx: WorkspaceContext, itemId: string, now: Record<string, string | number | null> | undefined): (row: ItemHistoryRow) => ReadWith {
  const [currency, unit] = [heldAround(ctx, itemId, 'currency', now?.currency), heldAround(ctx, itemId, 'unit', now?.unit)];
  return (row) => {
    const field = row.field ?? '';
    const [currencyNow, unitNow] = [itemAmountCurrency(ctx, field, now?.currency), itemQuantityUnit(field, now?.unit)];
    const [oldCurrency, newCurrency] = SALES_AMOUNTS.includes(field) ? currency(row) : [currencyNow, currencyNow];
    const [oldUnit, newUnit] = QUANTITIES.includes(field) ? unit(row) : [null, null];
    return { oldCurrency, newCurrency, currencyNow, oldUnit, newUnit, unitNow };
  };
}

export const ITEM_HISTORY_DEFAULT_LIMIT = 50;
export const ITEM_HISTORY_MAX_LIMIT = 200;

export interface ItemHistoryInput {
  itemId?: unknown;
  field?: unknown;
  /** Several fields in one list: the state of an item is its status and whether it is archived. */
  fields?: unknown;
  group?: unknown;
  limit?: unknown;
  /** The `nextBefore` of the previous page. */
  before?: unknown;
}

export function itemHistory(ctx: WorkspaceContext, input: ItemHistoryInput): Result<ItemHistoryOk> {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  if (typeof input.itemId !== 'string' || input.itemId.length === 0) return err('invalid_input', { field: 'itemId' });
  const itemId = input.itemId;
  const columns = itemHistoryColumns(ctx.store.db);
  const flags = new Set(columns.filter((c) => c.flag).map((c) => c.name));
  const hidden = itemHistoryWithheld(ctx);

  const where = ['h.workspace_id = ?', 'h.item_id = ?'];
  const params: (string | number)[] = [ctx.workspaceId, itemId];
  const only = (names: readonly string[]): void => {
    where.push(names.length === 0 ? '0' : `h.field IN (${names.map(() => '?').join(', ')})`);
    params.push(...names);
  };
  for (const [name, asked] of [['field', input.field], ['fields', input.fields]] as const) {
    if (asked === undefined || asked === null) continue;
    const list: unknown = name === 'field' ? [asked] : asked;
    const found = Array.isArray(list) ? list.map((x) => columns.find((c) => itemHistoryField(c.name) === x)?.name) : [];
    if (found.length === 0 || found.includes(undefined)) return err('invalid_input', { field: name, allowed: columns.map((c) => itemHistoryField(c.name)) });
    only(found as string[]);
  }
  if (input.group !== undefined && input.group !== null) {
    if (typeof input.group !== 'string' || !Object.hasOwn(ITEM_HISTORY_GROUPS, input.group)) {
      return err('invalid_input', { field: 'group', allowed: Object.keys(ITEM_HISTORY_GROUPS) });
    }
    only(columns.map((c) => c.name).filter((c) => itemHistoryGroupOf(c) === input.group));
  }
  if (hidden.length > 0) {
    where.push(`(h.field IS NULL OR h.field NOT IN (${hidden.map(() => '?').join(', ')}))`);
    params.push(...hidden);
  }
  let limit = ITEM_HISTORY_DEFAULT_LIMIT;
  if (input.limit !== undefined && input.limit !== null) {
    if (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > ITEM_HISTORY_MAX_LIMIT) {
      return err('invalid_input', { field: 'limit', min: 1, max: ITEM_HISTORY_MAX_LIMIT });
    }
    limit = input.limit;
  }
  if (input.before !== undefined && input.before !== null) {
    const anchor =
      typeof input.before === 'string'
        ? (ctx.store.db.prepare('SELECT seq FROM item_history WHERE workspace_id = ? AND item_id = ? AND id = ?').get(ctx.workspaceId, itemId, input.before) as { seq: number } | undefined)
        : undefined;
    if (anchor === undefined) return err('invalid_input', { field: 'before', reason: 'not an entry of this item' });
    where.push('h.seq < ?');
    params.push(anchor.seq);
  }

  const now = itemHistoryNow(ctx, itemId);
  if (now === undefined && ctx.store.db.prepare('SELECT 1 FROM item_history WHERE workspace_id = ? AND item_id = ? LIMIT 1').get(ctx.workspaceId, itemId) === undefined) {
    return err('not_found', { itemId });
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT h.*, a.actor AS proposed_by FROM item_history h
         LEFT JOIN agent_action a ON h.origin = 'release' AND a.workspace_id = h.workspace_id AND a.id = h.origin_ref
        WHERE ${where.join(' AND ')} ORDER BY h.seq DESC LIMIT ?`,
    )
    .all(...params, limit + 1) as ItemHistoryRow[];
  const page = rows.slice(0, limit);
  const beside = readWith(ctx, itemId, now);
  const value = (column: string | null, v: string | number | null): ItemHistoryValue => (column !== null && flags.has(column) && v !== null ? v === 1 : v);
  return ok<ItemHistoryOk>({
    entries: page.map((r) => ({
      id: r.id,
      seq: r.seq,
      itemId: r.item_id,
      kind: r.kind,
      field: r.field === null ? null : itemHistoryField(r.field),
      group: r.field === null ? null : itemHistoryGroupOf(r.field),
      oldValue: value(r.field, r.old_value),
      newValue: value(r.field, r.new_value),
      ...beside(r),
      actor: r.actor,
      at: r.at,
      verb: r.verb,
      origin: r.origin,
      originRef: r.origin_ref,
      proposedBy: r.proposed_by ?? null,
      changeSet: r.change_set,
      reason: r.reason,
      restores: r.restores,
      restorable: r.kind === 'changed' && r.field !== null && now !== undefined && r.field in now && now[r.field] !== r.old_value && itemHistoryCanHold(ctx, r.field, r.old_value),
    })),
    nextBefore: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
    withheld: hidden.map(itemHistoryField),
  });
}
