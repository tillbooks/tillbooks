/**
 * D04.6 (spec §4.8): TODAY'S BASE PRICES, READ AS RULES, and many prices in one call.
 *
 * `listPriceRules` answers the item prices, the sums of sets, the credit prices and every row of a price list in one
 * shape: who, where, what, from which day to which, from how much, and what. It works out NO price: a row in percent
 * answers its percent. What it does work out is what a reader needs to price by himself and that no single row says:
 *  - THE WINDOW. In one list, for one item or group, one unit and one break, the row with the latest first day wins,
 *    and only then its last day is read (`pick`, `priceLists.ts`): a row that has ended hides the older ones. So `to`
 *    is the earlier of the row's own last day (`writtenTo`) and the day before the next such row starts.
 *    The lists of one customer are asked as one, and so are those of one warehouse.
 *    A row that names the item's own main unit and one that names none are the same unit, but each ends only its own
 *    kind: on a day both count the one with the later first day goes, so the other loses that day (`from`, `to`,
 *    `except`) and has it back afterwards.
 *  - WHAT A SWITCH TURNS OFF (`off`), and a row no question reads (`unread`): its unit is none of the item's.
 * `test/sales/price-rules-parity.test.mjs` prices random books from this answer alone and must meet `price_resolve`.
 *
 * `priceSheet` asks the one resolver per cell and adds nothing. Both read only. §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { err, ok, type Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { isValidRateDate } from '../vat/rateEras.js';
import { knowsUnit, priceUnitOf, unitsOn, type UnitDay } from './itemUnits.js';
import { bookToday } from '../time/day.js';
import { chargedPrice } from './chargedPrice.js';
import { kitBase, siteScopeOn, type ItemG1Fields, type ResolvedPrice, type SegmentOrder } from './priceLists.js';
import { listsOfSegments, segmentKey, segmentsInUse, segmentsOfContact } from './segmentLists.js';
import { previousDay } from './priceSteps.js';
import { ruleReaches } from './priceRuleTry.js';
import { listPriceRuleDrafts, listStartedRules, priceRulesOn, shownRule, SHOWN_RULE_STATES } from './priceRuleStore.js';

export const PRICE_RULES_LIMIT = 200;
export const PRICE_RULES_MAX_LIMIT = 1000;
export const PRICE_SHEET_MAX_CELLS = 1000;

export const PRICE_RULE_STATES = ['live', 'waiting', 'rejected', 'replaced'] as const;
export type PriceRuleState = (typeof PRICE_RULE_STATES)[number];

/** One base price as a rule. */
export interface PriceRule {
  id: string;
  origin: 'item' | 'kit' | 'credit' | 'list_item' | 'list_group';
  step: 'base';
  kind: 'price' | 'amount' | 'percent' | 'sum';
  /** The price list, or the item. */
  name: string;
  priceListId?: string;
  who: { contactId?: string; segment?: string };
  where: { warehouseId?: string };
  what: { itemId?: string; priceGroup?: string };
  priceMinor?: number;
  amountMinor?: number;
  bp?: number;
  /** A set: what it is the sum of. */
  parts?: { itemId: string; quantityMilli: number }[];
  currency?: string;
  /** The unit it is stated in; null on a list row: the main unit of each item. */
  unit: string | null;
  minQtyMilli: number | null;
  /** The days it really counts, or, for a row that does not count (waiting, rejected), the days as written. */
  from: string | null;
  to: string | null;
  /** The first and last day as written, where a newer row took days from it. */
  writtenFrom?: string;
  writtenTo?: string;
  /** Days between `from` and `to` on which a newer row counts instead. */
  except?: { from: string; to: string }[];
  state: PriceRuleState;
  /** A person asked to end it; it counts until another one accepts. */
  closing?: true;
  /** No question reads it: it names a unit the item does not have, or its list is for nobody. */
  unread?: true;
  /** The settings that keep it from counting. */
  off?: ('items.units' | 'items.price.site_scope')[];
  /** The item it names is archived: a new question is refused. */
  archived?: true;
  /** An item price in a unit the item has no factor for, or a set that cannot be summed: the refusal its questions get. */
  error?: string;
}

export interface PriceRulesInput {
  itemId?: string;
  contactId?: string;
  priceListId?: string;
  at?: string;
  state?: string;
  limit?: number;
  offset?: number;
}

interface ListRow {
  id: string;
  name: string;
  contact_id: string | null;
  segment: string | null;
  warehouse_id: string | null;
}
interface StoredRow {
  id: string;
  price_list_id: string;
  key: string;
  price_minor: number | null;
  adjust_minor: number | null;
  adjust_bp: number | null;
  currency: string;
  valid_from: string;
  valid_to: string | null;
  unit: string | null;
  min_qty_milli: number | null;
  status: string | null;
  close_requested_by: string | null;
  /** Its place by first day, then by when it was written. */
  age: number;
}
type ItemRow = ItemG1Fields & { id: string; name: string; archived: number };

const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/** What a list row needs to know of the item it names. */
type ItemHead = Pick<ItemRow, 'id' | 'unit' | 'archived'>;
/** A list without a customer, segment or warehouse (only in a book of an older version): the resolver never asks it. */
const unscoped = (l: ListRow): boolean => l.contact_id === null && l.segment === null && l.warehouse_id === null;

/** Whether the row belongs to this workspace. */
function known(ctx: WorkspaceContext, table: 'contact' | 'price_list', id: string): boolean {
  return ctx.store.db.prepare(`SELECT 1 AS x FROM ${table} WHERE workspace_id = ? AND id = ?`).get(ctx.workspaceId, id) !== undefined;
}

/** The lists asked for, in the order the resolver asks them. */
function listsFor(ctx: WorkspaceContext, contactId: string | undefined): ListRow[] {
  const all = ctx.store.db
    .prepare('SELECT id, name, contact_id, segment, warehouse_id FROM price_list WHERE workspace_id = ? ORDER BY created_at, rowid')
    .all(ctx.workspaceId) as unknown as ListRow[];
  const rank = (l: ListRow): number => (l.contact_id !== null ? 0 : l.segment !== null ? 1 : 2);
  let lists = [...all].sort((a, b) => rank(a) - rank(b));
  if (contactId !== undefined) {
    // The segment lists in the order of the segments on the customer: the order they are asked in.
    const own = lists.filter((l) => l.contact_id === contactId);
    const segments = listsOfSegments(ctx, segmentsOfContact(ctx, contactId)).flatMap((s) => lists.filter((l) => l.id === s.priceListId));
    lists = [...own, ...segments, ...lists.filter((l) => l.warehouse_id !== null)];
  }
  return lists;
}

/** The row that can hide another: the lists of one customer are asked as one, those of one warehouse too, a segment list alone. */
const poolOf = (l: ListRow): string => (l.contact_id !== null ? `contact:${l.contact_id}` : l.segment !== null ? `list:${l.id}` : `warehouse:${l.warehouse_id}`);

/** The rows of one table in lists asked as one, oldest first within what competes: one item or group, one unit, one break. */
function rowsOf(ctx: WorkspaceContext, table: 'price_list_item' | 'price_list_group_price', listIds: readonly string[], key: string | null): StoredRow[] {
  const column = table === 'price_list_item' ? 'item_id' : 'price_group';
  const adjust = table === 'price_list_item' ? 'NULL AS adjust_minor, NULL AS adjust_bp' : 'adjust_minor, adjust_bp';
  return ctx.store.db
    .prepare(
      `SELECT id, price_list_id, ${column} AS key, price_minor, ${adjust}, currency, valid_from, valid_to, unit, min_qty_milli, status, close_requested_by,
              ROW_NUMBER() OVER (ORDER BY valid_from, created_at, rowid) AS age
         FROM ${table} WHERE workspace_id = ? AND price_list_id IN (${listIds.map(() => '?').join(', ')})${key === null ? '' : ` AND ${column} = ?`}
        ORDER BY ${column}, COALESCE(unit, ''), COALESCE(min_qty_milli, 0), valid_from, created_at, rowid`,
    )
    .all(ctx.workspaceId, ...listIds, ...(key === null ? [] : [key])) as unknown as StoredRow[];
}

/** A stretch of days; no last day: it goes on. */
type Days = { from: string; to: string | null };
const hasDays = (d: Days): boolean => d.to === null || d.to >= d.from;
const dayAfter = (day: string): string => new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);

/** Stretches of days without the days of another. */
function without(stretches: Days[], off: Days): Days[] {
  if (!hasDays(off)) return stretches;
  return stretches.flatMap((d) => {
    if ((off.to !== null && off.to < d.from) || (d.to !== null && off.from > d.to)) return [d];
    return [{ from: d.from, to: previousDay(off.from) }, ...(off.to === null ? [] : [{ from: dayAfter(off.to), to: d.to }])].filter(hasDays);
  });
}

/** The rules of the lists that are asked as one. */
function rulesOfPool(ctx: WorkspaceContext, lists: readonly ListRow[], item: ItemRow | undefined, itemOf: (id: string) => ItemHead | undefined, on: { units: boolean; sites: boolean; hasUnit: (itemId: string, unit: string) => boolean }): PriceRule[] {
  const out: PriceRule[] = [];
  const byId = new Map(lists.map((l) => [l.id, l]));
  for (const table of ['price_list_item', 'price_list_group_price'] as const) {
    const group = table === 'price_list_group_price';
    // An item without a price group is reached by no group row.
    if (item !== undefined && group && !text(item.price_group)) continue;
    const rows = rowsOf(ctx, table, [...byId.keys()], item === undefined ? null : group ? (item.price_group as string) : item.id);
    // The item a row prices: its own, or for a group row the one the question names (each item of a group has its own unit).
    const headOf = (r: StoredRow): ItemHead | undefined => (group ? item : itemOf(r.key));
    // The item's main unit by name is the main unit (`candidates`, `priceLists.ts`); with units off a named one counts nowhere.
    const unitOf = (r: StoredRow): string | null => (on.units && r.unit === headOf(r)?.unit ? null : r.unit);
    const trackOf = (r: StoredRow, unit: string | null): string => JSON.stringify([r.key, unit ?? '', r.min_qty_milli ?? 0]);
    const next = new Map<string, StoredRow>();
    const newest = new Map<string, StoredRow>();
    for (const r of rows.filter((x) => x.status === null || x.status === 'accepted').sort((a, b) => a.age - b.age)) {
      const track = trackOf(r, r.unit);
      const before = newest.get(track);
      if (before !== undefined) next.set(before.id, r);
      newest.set(track, r);
    }
    /** The days a row counts beside the rows of its own spelling: to the day before the next one starts. */
    const window = (r: StoredRow): Days => {
      const after = next.get(r.id);
      const cut = after === undefined ? null : previousDay(after.valid_from);
      const to = cut !== null && (r.valid_to === null || cut < r.valid_to) ? cut : r.valid_to;
      // The last day there is: no day comes after it.
      return { from: r.valid_from, to: to === '9999-12-31' ? null : to };
    };
    // The main unit in both spellings, by item or group and break: a younger row takes its days from one of the other.
    const spelled = new Map<string, StoredRow[]>();
    for (const r of rows) {
      if ((r.status !== null && r.status !== 'accepted') || unitOf(r) !== null) continue;
      spelled.set(trackOf(r, null), [...(spelled.get(trackOf(r, null)) ?? []), r]);
    }
    for (const r of rows) {
      const list = byId.get(r.price_list_id) as ListRow;
      const counts = r.status === null || r.status === 'accepted';
      const others = counts && unitOf(r) === null ? (spelled.get(trackOf(r, null)) as StoredRow[]).filter((o) => o.unit !== r.unit && o.age > r.age) : [];
      const left = counts ? others.map(window).reduce(without, [window(r)].filter(hasDays)) : [];
      const replaced = counts && left.length === 0;
      const { from } = left[0] ?? { from: r.valid_from };
      const last = left[left.length - 1];
      const to = last === undefined || last.to === null ? r.valid_to : last.to;
      const except = left.slice(1).map((d, i) => ({ from: dayAfter((left[i] as Days).to as string), to: previousDay(d.from) }));
      const off = [...(list.warehouse_id !== null && !on.sites ? ['items.price.site_scope' as const] : []), ...(r.unit !== null && !on.units ? ['items.units' as const] : [])];
      const head = headOf(r);
      const unread = unscoped(list) || (r.unit !== null && head !== undefined && r.unit !== head.unit && !on.hasUnit(head.id, r.unit));
      out.push({
        id: r.id,
        origin: group ? 'list_group' : 'list_item',
        step: 'base',
        kind: r.price_minor !== null ? 'price' : r.adjust_bp !== null ? 'percent' : 'amount',
        name: list.name,
        priceListId: list.id,
        who: { ...(list.contact_id !== null ? { contactId: list.contact_id } : {}), ...(list.segment !== null ? { segment: list.segment } : {}) },
        where: list.warehouse_id !== null ? { warehouseId: list.warehouse_id } : {},
        what: group ? { priceGroup: r.key } : { itemId: r.key },
        ...(r.price_minor !== null ? { priceMinor: r.price_minor } : r.adjust_bp !== null ? { bp: r.adjust_bp } : { amountMinor: r.adjust_minor as number }),
        // A percent has no currency of its own: it is one of the item's price.
        ...(r.price_minor === null && r.adjust_bp !== null ? {} : { currency: r.currency }),
        unit: r.unit,
        minQtyMilli: r.min_qty_milli,
        from,
        to,
        ...(from !== r.valid_from ? { writtenFrom: r.valid_from } : {}),
        ...(r.valid_to !== null && r.valid_to !== to ? { writtenTo: r.valid_to } : {}),
        ...(except.length > 0 ? { except } : {}),
        state: !counts ? (r.status === 'rejected' ? 'rejected' : 'waiting') : replaced ? 'replaced' : 'live',
        ...(counts && r.close_requested_by !== null ? { closing: true as const } : {}),
        ...(unread ? { unread: true as const } : {}),
        ...(off.length > 0 ? { off } : {}),
        ...(head?.archived === 1 ? { archived: true as const } : {}),
      });
    }
  }
  return out;
}

/** The prices an item has by itself: its own or the sum of its parts, and its credit price while that is asked. */
function rulesOfItem(ctx: WorkspaceContext, item: ItemRow, credit: boolean, at: UnitDay): PriceRule[] {
  const base = {
    step: 'base' as const,
    name: item.name,
    who: {},
    where: {},
    what: { itemId: item.id },
    currency: item.currency,
    minQtyMilli: null,
    from: null,
    to: null,
    state: 'live' as const,
    ...(item.archived === 1 ? { archived: true as const } : {}),
  };
  const unit = priceUnitOf(ctx, item.id);
  const broken = unit !== null && !knowsUnit(ctx, item.id, unit) ? { error: 'unit_factor_invalid' } : {};
  const out: PriceRule[] = [];
  if (credit && typeof item.credit_price_minor === 'number') {
    out.push({ ...base, id: `credit:${item.id}`, origin: 'credit', kind: 'price', priceMinor: item.credit_price_minor, unit, ...broken });
  }
  const kit = kitBase(ctx, item, at);
  if (kit === undefined) {
    out.push({ ...base, id: `item:${item.id}`, origin: 'item', kind: 'price', priceMinor: item.default_unit_price_minor, unit, ...broken });
    return out;
  }
  const parts = ctx.store.db
    .prepare('SELECT component_item_id AS itemId, quantity_milli AS quantityMilli FROM item_component WHERE workspace_id = ? AND set_item_id = ? ORDER BY position, rowid')
    .all(ctx.workspaceId, item.id) as unknown as { itemId: string; quantityMilli: number }[];
  const sum = kit as unknown as { discountBp?: number; error?: string };
  out.push({
    ...base,
    id: `kit:${item.id}`,
    origin: 'kit',
    kind: 'sum',
    parts,
    ...(kit.ok ? (sum.discountBp ? { bp: sum.discountBp } : {}) : { error: sum.error as string }),
    unit: item.unit,
  });
  return out;
}

/** `price_rules_list`. */
export function listPriceRules(ctx: WorkspaceContext, input: PriceRulesInput = {}): Result {
  for (const field of ['itemId', 'contactId', 'priceListId', 'at', 'state'] as const) {
    if (input[field] !== undefined && !text(input[field])) return err('invalid_input', { field });
  }
  const { at, state } = input;
  if (at !== undefined && (at.length !== 10 || !isValidRateDate(at))) return err('invalid_input', { field: 'at', reason: 'a day, YYYY-MM-DD' });
  // D04.4a: the drafts of the book. They price nothing, so they are only ever listed when asked for.
  if (state === 'draft') return listDrafts(ctx, input);
  // D04.4b: rules that are no draft stand after the base prices, `planned`, `over` and `withdrawn` alone.
  const rulesOn = priceRulesOn(ctx);
  const allowed: readonly string[] = rulesOn ? [...new Set([...PRICE_RULE_STATES, ...SHOWN_RULE_STATES])] : PRICE_RULE_STATES;
  if (state !== undefined && !allowed.includes(state)) return err('invalid_input', { field: 'state', allowed });
  const { limit = PRICE_RULES_LIMIT, offset = 0 } = input;
  if (!Number.isInteger(limit) || limit < 1 || limit > PRICE_RULES_MAX_LIMIT) return err('invalid_input', { field: 'limit', max: PRICE_RULES_MAX_LIMIT });
  if (!Number.isInteger(offset) || offset < 0) return err('invalid_input', { field: 'offset' });

  if (input.contactId !== undefined && !known(ctx, 'contact', input.contactId)) return err('not_found', { contactId: input.contactId });
  if (input.priceListId !== undefined && !known(ctx, 'price_list', input.priceListId)) return err('not_found', { priceListId: input.priceListId });
  const items = ctx.store.db
    .prepare(`SELECT * FROM item WHERE workspace_id = ?${input.itemId !== undefined ? ' AND id = ?' : ''} ORDER BY name, id`)
    .all(ctx.workspaceId, ...(input.itemId !== undefined ? [input.itemId] : [])) as unknown as ItemRow[];
  if (input.itemId !== undefined && items.length === 0) return err('not_found', { itemId: input.itemId });

  const units = new Map<string, boolean>();
  /** Whether an item has a unit, asked once per item and unit: a long list names the same few again and again. */
  const hasUnit = (itemId: string, unit: string): boolean => {
    const key = JSON.stringify([itemId, unit]);
    const answer = units.get(key) ?? knowsUnit(ctx, itemId, unit);
    units.set(key, answer);
    return answer;
  };
  const on = { units: unitsOn(ctx), sites: siteScopeOn(ctx), hasUnit };
  const credit = getSetting<string>(ctx, 'items.price.credit') === 'own';
  const asked = (r: PriceRule): boolean =>
    (state === undefined || r.state === state) &&
    (at === undefined || (r.state === 'live' && r.off === undefined && r.unread !== true && r.archived !== true && (r.from === null || r.from <= at) && (r.to === null || r.to >= at) && r.except?.some((d) => d.from <= at && d.to >= at) !== true));

  const heads = new Map(items.map((x) => [x.id, x]));
  const pools = new Map<string, ListRow[]>();
  for (const l of listsFor(ctx, input.contactId)) pools.set(poolOf(l), [...(pools.get(poolOf(l)) ?? []), l]);
  // One list alone is still read beside the ones it is asked with: a row of another can end a row of this one.
  const wanted = [...pools.values()].filter((p) => input.priceListId === undefined || p.some((l) => l.id === input.priceListId));
  const fromLists = wanted
    .flatMap((p) => rulesOfPool(ctx, p, input.itemId !== undefined ? items[0] : undefined, (id) => heads.get(id), on))
    .filter((r) => (input.priceListId === undefined || r.priceListId === input.priceListId) && asked(r));
  // An item's own rules are always live, so only the ones on this page are worked out. An archived item prices no new
  // question, so none of its rules counts on a day.
  const rules = fromLists.slice(offset, offset + limit);
  let total = fromLists.length;
  if (input.priceListId === undefined && (state === undefined || state === 'live')) {
    for (const item of items) {
      if (at !== undefined && item.archived === 1) continue;
      const count = credit && typeof item.credit_price_minor === 'number' ? 2 : 1;
      if (total + count > offset && total < offset + limit) {
        rulesOfItem(ctx, item, credit, at ?? (() => bookToday(ctx))).forEach((r, i) => {
          if (total + i >= offset && total + i < offset + limit) rules.push(r);
        });
      }
      total += count;
    }
  }
  const started = rulesOn && input.priceListId === undefined ? startedRules(ctx, input) : [];
  const page: unknown[] = [...rules, ...started.slice(Math.max(0, offset - total), Math.max(0, offset + limit - total))];
  total += started.length;
  return ok({
    rules: page,
    total,
    nextOffset: offset + limit < total ? offset + limit : null,
    // The order they are asked in, the first that answers counts; within a list an item's own rows before its group's.
    order: [...(credit ? ['credit'] : []), 'contact', 'segment', ...(on.sites ? ['site'] : []), 'base'],
    segmentOrder: getSetting<SegmentOrder>(ctx, 'items.price.segment_order'),
  });
}

/** The written rules that are no draft, as asked: they reach the item and the customer, and on a day only what counts then. */
function startedRules(ctx: WorkspaceContext, { itemId, contactId, at, state }: PriceRulesInput): unknown[] {
  const stored = listStartedRules(ctx);
  if (stored.length === 0) return [];
  const today = bookToday(ctx);
  const reaches = ruleReaches(ctx, { ...(itemId !== undefined ? { itemId } : {}), ...(contactId !== undefined ? { contactId } : {}) });
  return stored
    .filter((r) => reaches(r) && (at === undefined || (r.state === 'live' && (r.validFrom === null || r.validFrom <= at) && (r.validTo === null || r.validTo >= at))))
    .map((r) => ({ ...shownRule(r, today), origin: 'rule' as const }))
    .filter((r) => state === undefined || r.state === state);
}

/** `price_rules_list` with `state: 'draft'`. */
function listDrafts(ctx: WorkspaceContext, input: PriceRulesInput): Result {
  if (!priceRulesOn(ctx)) return err('setting_off', { setting: 'items.price.rules' });
  for (const field of ['itemId', 'contactId', 'priceListId', 'at'] as const) if (input[field] !== undefined) return err('invalid_input', { field, reason: 'drafts are listed whole' });
  const { limit = PRICE_RULES_LIMIT, offset = 0 } = input;
  if (!Number.isInteger(limit) || limit < 1 || limit > PRICE_RULES_MAX_LIMIT) return err('invalid_input', { field: 'limit', max: PRICE_RULES_MAX_LIMIT });
  if (!Number.isInteger(offset) || offset < 0) return err('invalid_input', { field: 'offset' });
  const all = listPriceRuleDrafts(ctx);
  return ok({ rules: all.slice(offset, offset + limit).map((r) => ({ ...r, origin: 'rule' as const })), total: all.length, nextOffset: offset + limit < all.length ? offset + limit : null });
}

export interface PriceSheetColumn {
  contactId?: string;
  segment?: string;
  quantityMilli?: number;
  at?: string;
}

/** `price_sheet`: items down, columns across, each cell one answer of the resolver or its refusal. */
export function priceSheet(ctx: WorkspaceContext, input: { items?: unknown; columns?: unknown; unit?: unknown }): Result {
  // What belongs in a column and stands beside it would be passed over in silence: a price for today, for nobody.
  for (const field of ['contactId', 'segment', 'quantityMilli', 'at']) if ((input as Record<string, unknown>)[field] !== undefined) return err('invalid_input', { field, reason: 'belongs in a column' });
  const items = input.items;
  if (!Array.isArray(items) || items.length === 0 || !items.every(text)) return err('invalid_input', { field: 'items' });
  if (!Array.isArray(input.columns) || input.columns.length === 0) return err('invalid_input', { field: 'columns' });
  if (input.unit !== undefined && !text(input.unit)) return err('invalid_input', { field: 'unit' });
  const cells = items.length * input.columns.length;
  if (cells > PRICE_SHEET_MAX_CELLS) return err('too_many_cells', { cells, max: PRICE_SHEET_MAX_CELLS });

  const itemOf = ctx.store.db.prepare('SELECT 1 AS x FROM item WHERE workspace_id = ? AND id = ?');
  for (const itemId of items) if (itemOf.get(ctx.workspaceId, itemId) === undefined) return err('not_found', { itemId });
  const columns: PriceSheetColumn[] = [];
  let segments: Set<string> | undefined;
  const heads: { unknownSegment?: true }[] = [];
  for (const [i, raw] of input.columns.entries()) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return err('invalid_input', { field: 'columns', column: i });
    const c = raw as PriceSheetColumn;
    const wrong = (field: string, reason?: string): Result => err('invalid_input', { field, column: i, ...(reason !== undefined ? { reason } : {}) });
    for (const field of Object.keys(c)) if (!['contactId', 'segment', 'quantityMilli', 'at'].includes(field)) return wrong(field, 'unknown_field');
    for (const field of ['contactId', 'segment', 'at'] as const) if (c[field] !== undefined && !text(c[field])) return wrong(field);
    if (c.contactId !== undefined && c.segment !== undefined) return wrong('segment', 'a column asks for a customer or for a segment');
    if (c.quantityMilli !== undefined && (!Number.isSafeInteger(c.quantityMilli) || c.quantityMilli <= 0)) return wrong('quantityMilli');
    if (c.at !== undefined && (c.at.length !== 10 || !isValidRateDate(c.at))) return wrong('at', 'a day, YYYY-MM-DD');
    if (c.contactId !== undefined && !known(ctx, 'contact', c.contactId)) return err('not_found', { contactId: c.contactId, column: i });
    if (c.segment !== undefined) segments ??= segmentsInUse(ctx);
    heads.push(c.segment !== undefined && segments?.has(segmentKey(c.segment)) !== true ? { unknownSegment: true } : {});
    columns.push(c);
  }
  const unit = input.unit as string | undefined;
  return ok({
    columns: heads,
    rows: items.map((itemId: string) => ({
      itemId,
      cells: columns.map((c) => {
        const r = chargedPrice(
          ctx,
          { itemId, ...(unit !== undefined ? { unit } : {}), ...(c.contactId !== undefined ? { contactId: c.contactId } : {}), ...(c.quantityMilli !== undefined ? { quantityMilli: c.quantityMilli } : {}), ...(c.at !== undefined ? { at: c.at } : {}) },
          c.segment !== undefined ? { segments: [c.segment] } : {},
        );
        if (!r.ok) return { error: (r as unknown as { error: string }).error };
        const p = r as unknown as ResolvedPrice;
        return { priceMinor: p.priceMinor, currency: p.currency, source: p.source };
      }),
    })),
  });
}
