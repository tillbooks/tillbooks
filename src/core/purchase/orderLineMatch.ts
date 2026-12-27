/**
 * D00 US-D00.14a (A13): which stored value (a VAT code, an expense account) a line of an order edit keeps. `po_upsert`
 * names an order's lines again without ids, so an item that stands TWICE on the order can be mixed up: the value of one
 * line must never move to the other. A value is kept only on an unambiguous match:
 *
 *  1. the line has the same quantity and price as exactly one stored line of the item, no other line has them, and
 *     nothing speaks against it: its description or project is not that of ANOTHER stored line, no OTHER line carries
 *     the text that marks the stored one, and it stands in the
 *     place of that stored line (or of one with the same value), unless its description or project names it alone.
 *     Two lines that exchange their quantities look exactly like two lines that change places, so without a text that
 *     tells them apart neither is kept, or
 *  2. every stored line of the item carries the same value (one stored line is that case), and the edit names no more
 *     lines than are stored.
 *
 * A line beyond the stored ones is `new`. Anything else is `ambiguous`: the caller resolves the line again and names it.
 * Pure: no database, no setting.
 */

import { MICRO_PER_RAPPEN, lineMoneyOf, qtyMilliOf } from './poLineMath.js';
import type { PoLineRow } from './poShared.js';

export interface OrderLineKey {
  itemId: string | null;
  /** Quantity, price and price unit as one text, or null when the line does not state them all. */
  exact: string | null;
  /** What the line states of itself, or null. */
  description: string | null;
  projectId: string | null;
}

export type StoredLineValue<V> = { kind: 'kept'; value: V } | { kind: 'new' } | { kind: 'ambiguous'; previous: V[] };

const textOf = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
const exactText = (qtyMilli: number, unitPriceMicro: number, priceUnit: number): string => `${qtyMilli}|${unitPriceMicro}|${priceUnit}`;

/** The key of a stored order line. */
export function storedLineKey(line: PoLineRow): OrderLineKey {
  const m = lineMoneyOf(line);
  return { itemId: line.item_id, exact: exactText(m.qtyMilli, m.unitPriceMicro, m.priceUnit), description: textOf(line.description), projectId: textOf(line.project_id) };
}

/** The key of a line as the caller (or the resolved line) names it. */
export function namedLineKey(line: { itemId?: string | null; qty?: unknown; qtyMilli?: unknown; unitPriceMicro?: number | null; unitPriceRappen?: number | null; priceUnit?: number | null; description?: string | null; projectId?: string | null }): OrderLineKey {
  const itemId = typeof line.itemId === 'string' && line.itemId.length > 0 ? line.itemId : null;
  const qtyMilli = qtyMilliOf(line.qty, line.qtyMilli);
  const micro = typeof line.unitPriceMicro === 'number' ? line.unitPriceMicro : typeof line.unitPriceRappen === 'number' ? line.unitPriceRappen * MICRO_PER_RAPPEN : null;
  return { itemId, exact: qtyMilli === null || micro === null ? null : exactText(qtyMilli, micro, line.priceUnit ?? 1), description: textOf(line.description), projectId: textOf(line.projectId) };
}

/** The texts by which a person tells two lines of one item apart. */
const TEXTS = ['description', 'projectId'] as const;

/** Whether a text of the line names ANOTHER stored line of the item than the one its quantity and price say. */
function namesAnother(line: OrderLineKey, hit: OrderLineKey, old: readonly OrderLineKey[]): boolean {
  return TEXTS.some((f) => line[f] !== null && line[f] !== hit[f] && old.some((o) => o !== hit && o[f] === line[f]));
}

/** Whether a text says that the line IS the stored one: no other stored line has it, and every other named line states another. */
function namesOnly(line: OrderLineKey, hit: OrderLineKey, old: readonly OrderLineKey[], named: readonly OrderLineKey[]): boolean {
  return TEXTS.some((f) => line[f] !== null && line[f] === hit[f] && !old.some((o) => o !== hit && o[f] === line[f]) && !named.some((n) => n !== line && (n[f] === null || n[f] === line[f])));
}

/** Whether ANOTHER named line carries the text that marks the stored one: then that line is it, not this one. */
function claimedByAnother(line: OrderLineKey, hit: OrderLineKey, old: readonly OrderLineKey[], named: readonly OrderLineKey[]): boolean {
  return TEXTS.some((f) => hit[f] !== null && line[f] !== hit[f] && !old.some((o) => o !== hit && o[f] === hit[f]) && named.some((n) => n[f] === hit[f]));
}

/** What each line keeps, in the order of `lines`. A line without an item is always `new`. */
export function matchStoredValues<V>(stored: readonly (OrderLineKey & { value: V })[], lines: readonly OrderLineKey[]): StoredLineValue<V>[] {
  const out: StoredLineValue<V>[] = lines.map(() => ({ kind: 'new' }));
  for (const itemId of new Set(lines.map((l) => l.itemId))) {
    if (itemId === null) continue;
    const old = stored.filter((l) => l.itemId === itemId);
    if (old.length === 0) continue;
    const named = lines.flatMap((l, i) => (l.itemId === itemId ? [{ ...l, i }] : []));
    const matched = new Set<OrderLineKey>();
    const open = named.filter((l, place) => {
      const same = l.exact === null ? [] : old.filter((o) => o.exact === l.exact);
      if (same.length !== 1 || named.filter((n) => n.exact === l.exact).length !== 1) return true;
      const hit = same[0] as OrderLineKey & { value: V };
      if (namesAnother(l, hit, old) || claimedByAnother(l, hit, old, named)) return true;
      const stands = old[place]; // the stored line whose place this one takes
      if (hit !== stands && hit.value !== stands?.value && !namesOnly(l, hit, old, named)) return true;
      matched.add(hit);
      out[l.i] = { kind: 'kept', value: hit.value };
      return false;
    });
    const rest = old.filter((o) => !matched.has(o));
    if (rest.length === 0) continue;
    const one = old.every((o) => o.value === old[0]?.value);
    for (const l of open) out[l.i] = one && open.length <= rest.length ? { kind: 'kept', value: (rest[0] as { value: V }).value } : { kind: 'ambiguous', previous: rest.map((o) => o.value) };
  }
  return out;
}
