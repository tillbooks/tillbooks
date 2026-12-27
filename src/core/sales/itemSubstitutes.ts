/**
 * D03 US-D03.42, D00 US-D00.52 (row orders-swap): which items may stand in for one that is out of stock.
 *
 *  - `item_substitute_set` replaces the whole list of one item: a `substitute` (one way, or both ways) or its `successor`,
 *    each from and until a day. A line of successors never comes back to its start and is never longer than five.
 *  - `item_substitute_list` answers what may stand in on a day, each with what is free of it that day.
 *
 * Nothing is swapped by itself. The person or the agent takes the other item onto the line, and it is priced as every line.
 * §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { bookToday, isCalendarDay } from '../time/day.js';
import { freeOn, inspectionDayOf, stockFacts, stockTimeline } from '../stock/itemStock.js';

/** `off` (default) or `on`. */
export const SUBSTITUTES_SETTING = 'items.substitutes';
export const SUBSTITUTE_KINDS = ['substitute', 'successor'] as const;
/** The most items one item names, and the most successors in a row. */
const MOST = 20;
const LONGEST = 5;

interface ItemRow {
  id: string;
  name: string;
  item_sku: string | null;
  unit: string | null;
  track_stock: number;
  archived: number;
  is_sold: number;
  sale_block: string | null;
}
interface SubstituteRow {
  item_id: string;
  substitute_item_id: string;
  kind: string;
  both_ways: number;
  valid_from: string | null;
  valid_to: string | null;
}

const settingOff = (ctx: WorkspaceContext): Result | null => (getSetting<string>(ctx, SUBSTITUTES_SETTING) === 'on' ? null : err('setting_off', { setting: SUBSTITUTES_SETTING }));

const readItem = (ctx: WorkspaceContext, id: unknown): ItemRow | undefined =>
  typeof id !== 'string'
    ? undefined
    : (ctx.store.db.prepare('SELECT id, name, item_sku, unit, track_stock, archived, is_sold, sale_block FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as ItemRow | undefined);

/** Why an item cannot be sold instead, or null. */
const notSellable = (item: ItemRow): 'archived' | 'not_sold' | 'blocked' | null =>
  item.archived === 1 ? 'archived' : item.is_sold === 0 ? 'not_sold' : item.sale_block === 'refuse' ? 'blocked' : null;

const ownList = (ctx: WorkspaceContext, itemId: string): SubstituteRow[] =>
  ctx.store.db.prepare('SELECT * FROM item_substitute WHERE workspace_id = ? AND item_id = ? ORDER BY position').all(ctx.workspaceId, itemId) as SubstituteRow[];

const shown = (r: SubstituteRow) => ({ itemId: r.substitute_item_id, kind: r.kind, bothWays: r.both_ways === 1, validFrom: r.valid_from, validTo: r.valid_to });

/** The successors after `from`, item by item, whatever their days; `start` among them is a circle. */
function successorsAfter(ctx: WorkspaceContext, start: string, from: string): { circle: boolean; longest: number } {
  const next = ctx.store.db.prepare("SELECT substitute_item_id AS id FROM item_substitute WHERE workspace_id = ? AND item_id = ? AND kind = 'successor'");
  const seen = new Set<string>([from]);
  let level = [from];
  let longest = 0;
  while (level.length > 0) {
    if (level.includes(start)) return { circle: true, longest };
    const after = [...new Set(level.flatMap((id) => (next.all(ctx.workspaceId, id) as { id: string }[]).map((r) => r.id)))].filter((id) => !seen.has(id));
    for (const id of after) seen.add(id);
    if (after.length > 0) longest += 1;
    level = after;
  }
  return { circle: false, longest };
}

/** How many successors in a row lead to an item. */
function successorsBefore(ctx: WorkspaceContext, itemId: string): number {
  const before = ctx.store.db.prepare("SELECT item_id AS id FROM item_substitute WHERE workspace_id = ? AND substitute_item_id = ? AND kind = 'successor'");
  const seen = new Set<string>([itemId]);
  let level = [itemId];
  let n = 0;
  for (;;) {
    level = [...new Set(level.flatMap((id) => (before.all(ctx.workspaceId, id) as { id: string }[]).map((r) => r.id)))].filter((id) => !seen.has(id));
    if (level.length === 0) return n;
    for (const id of level) seen.add(id);
    n += 1;
  }
}

export function itemSubstituteSet(ctx: WorkspaceContext, input: { itemId?: unknown; substitutes?: unknown; idempotencyKey?: unknown }): Result {
  const off = settingOff(ctx);
  if (off !== null) return off;
  const key = input.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  // Judged and written in one transaction. The memo is of the write alone: a refusal is judged again on every call.
  return ctx.store.tx(() => {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'item_substitute_set');
    if (replay !== undefined) return replay;
    const item = readItem(ctx, input.itemId);
    if (item === undefined) return err('not_found', { itemId: input.itemId ?? null });
    const asked = input.substitutes;
    if (!Array.isArray(asked) || asked.length > MOST) return err('invalid_input', { field: 'substitutes', max: MOST });
    const rows: SubstituteRow[] = [];
    for (const [index, raw] of asked.entries()) {
      const at = { position: index + 1 };
      const s = (raw ?? {}) as { itemId?: unknown; kind?: unknown; bothWays?: unknown; validFrom?: unknown; validTo?: unknown };
      const other = readItem(ctx, s.itemId);
      if (other === undefined) return err('not_found', { ...at, itemId: s.itemId ?? null });
      if (rows.some((r) => r.substitute_item_id === other.id)) return err('invalid_input', { ...at, field: 'itemId', reason: 'named twice' });
      const kind = s.kind ?? 'substitute';
      if (kind !== 'substitute' && kind !== 'successor') return err('invalid_input', { ...at, field: 'kind', allowed: SUBSTITUTE_KINDS });
      if (s.bothWays !== undefined && typeof s.bothWays !== 'boolean') return err('invalid_input', { ...at, field: 'bothWays' });
      if (kind === 'successor' && s.bothWays === true) return err('invalid_input', { ...at, field: 'bothWays', reason: 'a successor stands in one way' });
      for (const field of ['validFrom', 'validTo'] as const) {
        const day = s[field] ?? null;
        if (day !== null && (typeof day !== 'string' || !isCalendarDay(day))) return err('invalid_input', { ...at, field, reason: 'a day, YYYY-MM-DD' });
      }
      const from = (s.validFrom as string | null | undefined) ?? null;
      const to = (s.validTo as string | null | undefined) ?? null;
      if (from !== null && to !== null && to < from) return err('invalid_input', { ...at, field: 'validTo', reason: 'before validFrom' });
      if (other.id === item.id) return err('substitute_cycle', { ...at, itemId: other.id });
      const why = notSellable(other);
      if (why !== null) return err('substitute_not_sold', { ...at, itemId: other.id, reason: why });
      if (kind === 'successor') {
        const { circle, longest } = successorsAfter(ctx, item.id, other.id);
        if (circle) return err('substitute_cycle', { ...at, itemId: other.id });
        if (successorsBefore(ctx, item.id) + 1 + longest > LONGEST) return err('substitute_cycle', { ...at, itemId: other.id, reason: 'too many successors in a row', max: LONGEST });
      }
      rows.push({ item_id: item.id, substitute_item_id: other.id, kind, both_ways: s.bothWays === true ? 1 : 0, valid_from: from, valid_to: to });
    }
    const previous = ownList(ctx, item.id).map(shown);
    const next = rows.map(shown);
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'item_substitute_set', (): Result => {
      if (JSON.stringify(previous) === JSON.stringify(next)) return ok({ itemId: item.id, substitutes: next, previous, changed: false });
      ctx.store.db.prepare('DELETE FROM item_substitute WHERE workspace_id = ? AND item_id = ?').run(ctx.workspaceId, item.id);
      const insert = ctx.store.db.prepare(
        `INSERT INTO item_substitute (id, workspace_id, item_id, substitute_item_id, kind, both_ways, valid_from, valid_to, position, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const now = ctx.clock.now();
      for (const [i, r] of rows.entries()) insert.run(ctx.ids.next('isub'), ctx.workspaceId, r.item_id, r.substitute_item_id, r.kind, r.both_ways, r.valid_from, r.valid_to, i + 1, now, ctx.actor);
      ctx.audit.record({ entityKind: 'item_substitute', entityId: item.id, action: 'update', actor: ctx.actor, at: now });
      return ok({ itemId: item.id, substitutes: next, previous, changed: true });
    });
  });
}

/** What is free of an item on a day, without the goods in inspection and with them; null for one that keeps no stock. */
function freeOf(ctx: WorkspaceContext, itemId: string, on: string, today: string): { free: number; ifInspected: number } | null {
  const f = stockFacts(ctx, itemId, today);
  if ('refusal' in f) return null;
  return { free: freeOn(stockTimeline(f, { inspectionDay: null }).days, on), ifInspected: freeOn(stockTimeline(f, { inspectionDay: inspectionDayOf(ctx, today) }).days, on) };
}

export function itemSubstituteList(ctx: WorkspaceContext, input: { itemId?: unknown; on?: unknown } = {}): Result {
  const off = settingOff(ctx);
  if (off !== null) return off;
  const today = bookToday(ctx);
  const on = input.on ?? today;
  if (typeof on !== 'string' || !isCalendarDay(on) || on < today) return err('invalid_input', { field: 'on', reason: 'a day, today or later' });
  const item = readItem(ctx, input.itemId);
  if (item === undefined) return err('not_found', { itemId: input.itemId ?? null });
  const own = ownList(ctx, item.id);
  // The other way round: an item that names this one and works both ways. A row of its own wins.
  const back = (ctx.store.db.prepare('SELECT * FROM item_substitute WHERE workspace_id = ? AND substitute_item_id = ? AND both_ways = 1 ORDER BY created_at, id').all(ctx.workspaceId, item.id) as SubstituteRow[])
    .filter((r) => !own.some((o) => o.substitute_item_id === r.item_id))
    .map((r) => ({ ...r, substitute_item_id: r.item_id }));
  const stock = (i: ItemRow) => {
    const f = i.track_stock === 1 ? freeOf(ctx, i.id, on, today) : null;
    return { itemId: i.id, name: i.name, sku: i.item_sku, unit: i.unit, free: f?.free ?? null, freeIfInspected: f?.ifInspected ?? null };
  };
  const substitutes: unknown[] = [];
  const notOffered: unknown[] = [];
  for (const r of [...own, ...back]) {
    const other = readItem(ctx, r.substitute_item_id) as ItemRow;
    const why = r.valid_from !== null && on < r.valid_from ? 'not_yet' : r.valid_to !== null && on > r.valid_to ? 'over' : notSellable(other);
    const row = { kind: r.kind, bothWays: r.both_ways === 1, validFrom: r.valid_from, validTo: r.valid_to };
    if (why === null) substitutes.push({ ...stock(other), ...row });
    else notOffered.push({ itemId: other.id, name: other.name, ...row, reason: why });
  }
  return ok({ on, item: stock(item), substitutes, notOffered });
}
