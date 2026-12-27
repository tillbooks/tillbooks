/**
 * D00 US-D00.56 (R1 snapshot, R2 one fact one source; repairs defect D9): the cost a sales line keeps.
 *
 * `itemCostAt()` is the one function every margin reader asks for an item's cost on a day: today the item's own
 * `cost_price_minor` (`cost_source` = `item`), null when none. The movement cost (J03) and the site cost of
 * `items.cost.by_site` join this function when their slices land (G2, G3), so no reader changes then.
 *
 * `so_line` stamps its cost at create, so the order margin reads the stamp: a cost moving from 8.00 to 10.00 no
 * longer moves the margin of an open or delivered order. A stamp is written once (only while `cost_source` is
 * still null) and never changed; a line with no stamp (older than the column) reads live exactly as before.
 * The cost is a derived stamp, never a person's input, and never prints on the customer's document.
 */
import type { WorkspaceContext } from '../context.js';
import { RATE_ONE } from '../fx/rateMath.js';
import { writeSoLinePrintStamp } from './lineWriter.js';

export type CostSource = 'movement' | 'site' | 'item';

export interface ItemCost {
  costPriceMinor: number | null;
  costSource: CostSource | null;
}

/** R2: the item's cost on a day (§H-TENANT: another workspace's item answers no cost). */
export function itemCostAt(ctx: WorkspaceContext, itemId: string | null, _date?: string): ItemCost {
  if (itemId === null) return { costPriceMinor: null, costSource: null };
  const row = ctx.store.db
    .prepare('SELECT cost_price_minor FROM item WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, itemId) as { cost_price_minor: number | null } | undefined;
  if (row === undefined || typeof row.cost_price_minor !== 'number') return { costPriceMinor: null, costSource: null };
  return { costPriceMinor: row.cost_price_minor, costSource: 'item' };
}

/**
 * What a line costs, in whole Rappen, half away from zero, rounded once at the end. The cost is recorded per STOCK unit and in
 * the company's currency; the line counts in its own unit, so its stamped factor stands between them (3 Bund of 25 m are
 * 75 m). `rate` (francs for one unit of the line's money, scaled) turns the cost into the currency of the line.
 */
export function costOfLine(costPriceMinor: number, qtyMilli: number, stamp: { unit_num?: number | null; unit_den?: number | null }, rate: bigint = RATE_ONE): number {
  const own = typeof stamp.unit_num === 'number' && typeof stamp.unit_den === 'number';
  const top = BigInt(costPriceMinor) * BigInt(qtyMilli) * BigInt(own ? (stamp.unit_num as number) : 1) * RATE_ONE;
  const under = 1000n * BigInt(own ? (stamp.unit_den as number) : 1) * rate;
  const size = ((top < 0n ? -top : top) * 2n + under) / (2n * under);
  return Number(top < 0n ? -size : size);
}

/**
 * Stamp order lines at create (inside the caller's transaction): the item's name and unit as the confirmation and
 * the delivery note print them (`stamp_name`, `stamp_unit`), and the cost of the day. Each stamp is written once,
 * only while it is still null. A line without an item stamps nothing; a line whose item has no cost keeps a null
 * cost with `cost_source` null, so the margin shows a hyphen, never 0.
 */
export function stampSoLines(ctx: WorkspaceContext, soLineIds: readonly string[]): void {
  const read = ctx.store.db.prepare('SELECT item_id FROM so_line WHERE workspace_id = ? AND id = ?');
  const item = ctx.store.db.prepare('SELECT name, unit FROM item WHERE workspace_id = ? AND id = ?');
  const writeCost = ctx.store.db.prepare('UPDATE so_line SET cost_price_minor = ?, cost_source = ? WHERE workspace_id = ? AND id = ? AND cost_source IS NULL');
  for (const id of soLineIds) {
    const line = read.get(ctx.workspaceId, id) as { item_id: string | null } | undefined;
    if (line === undefined || line.item_id === null) continue;
    const row = item.get(ctx.workspaceId, line.item_id) as { name: string; unit: string | null } | undefined;
    // The print stamp writes `stamp_unit`, so it goes through the one line writer (D00 G1, `lineWriter.ts`).
    if (row !== undefined) writeSoLinePrintStamp(ctx, id, row.name, row.unit);
    const cost = itemCostAt(ctx, line.item_id);
    if (cost.costSource === null) continue;
    writeCost.run(cost.costPriceMinor, cost.costSource, ctx.workspaceId, id);
  }
}

/** The name and unit a printed order line shows: its stamp, else (a line older than the stamp) the live item. */
export function printedItemText(
  stamped: { stamp_name?: string | null; stamp_unit?: string | null } | undefined,
  live: { name: string; unit: string | null } | undefined,
): { name: string | undefined; unit: string | null } {
  if (stamped !== undefined && typeof stamped.stamp_name === 'string') return { name: stamped.stamp_name, unit: stamped.stamp_unit ?? null };
  return { name: live?.name, unit: live?.unit ?? null };
}
