/**
 * D236 ek-use-item-cost (decision 11, e11): does a purchase change the item's purchase price?
 *
 * `purchasing.update_item_cost` (human only, money path) is `off` by default: a purchase never changes
 * the item. `on_receipt`, `on_bill` and `on_send` name the ONE moment that may: the goods receipt, the
 * supplier bill matched to the order, or the send of the order. `followItemCost` is the function each of
 * those three paths calls with its own trigger; it does nothing unless the setting names that trigger.
 *
 * What it writes: for each item line of the order (or the named lines), the line's CHF base unit price
 * (`unit_price_base_rappen`, H-FX: a EUR order writes its converted price) becomes the item's
 * `cost_price_minor`, through D00's own `updateItem` (every item rule holds), plus one audit-chain row
 * per changed item naming the order. An item whose cost already equals the price is left alone, so a
 * repeated call changes nothing. A free-text line (no item) is skipped. §H-TENANT: the order, its lines
 * and the items are read in this workspace only.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { updateItem } from '../sales/item.js';
import { appendAuditLog } from '../ledger/auditLog.js';

export type ItemCostTrigger = 'receipt' | 'bill' | 'send';

export interface ItemCostChange {
  itemId: string;
  fromMinor: number | null;
  toMinor: number;
  poLineId: string;
}

export function followItemCost(
  ctx: WorkspaceContext,
  trigger: ItemCostTrigger,
  input: { poId: string; poLineIds?: readonly string[] },
): { changed: ItemCostChange[] } {
  if (getSetting<string>(ctx, 'purchasing.update_item_cost') !== `on_${trigger}`) return { changed: [] };
  const lines = ctx.store.db
    .prepare(
      `SELECT l.id, l.item_id, l.unit_price_base_rappen, i.cost_price_minor
         FROM po_line l
         JOIN item i ON i.workspace_id = l.workspace_id AND i.id = l.item_id
        WHERE l.workspace_id = ? AND l.po_id = ? AND l.item_id IS NOT NULL
        ORDER BY l.sort, l.id`,
    )
    .all(ctx.workspaceId, input.poId) as { id: string; item_id: string; unit_price_base_rappen: number; cost_price_minor: number | null }[];
  const wanted = input.poLineIds === undefined ? null : new Set(input.poLineIds);
  const changed: ItemCostChange[] = [];
  const done = new Set<string>();
  // The LAST line of an item wins when an order holds it twice (the price the order ends on).
  for (const l of [...lines].reverse()) {
    if (wanted !== null && !wanted.has(l.id)) continue;
    if (done.has(l.item_id)) continue;
    done.add(l.item_id);
    if (l.cost_price_minor === l.unit_price_base_rappen) continue;
    const r = updateItem(ctx, { itemId: l.item_id, patch: { costPriceMinor: l.unit_price_base_rappen } });
    if (!r.ok) continue;
    appendAuditLog(
      { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
      {
        entityKind: 'item',
        entityId: l.item_id,
        action: `cost_price from purchase order ${input.poId} at ${trigger}: ${l.cost_price_minor ?? 'none'} -> ${l.unit_price_base_rappen}`,
        actor: ctx.actor,
        at: ctx.clock.now(),
      },
    );
    changed.push({ itemId: l.item_id, fromMinor: l.cost_price_minor, toMinor: l.unit_price_base_rappen, poLineId: l.id });
  }
  return { changed: changed.reverse() };
}

/**
 * The A17 SEAM for `on_bill` (named for area 07): called right after a supplier bill posts, inside its
 * transaction. Every order the bill is linked to (`po_bill_link`: the bill drafted from the order or matched to it)
 * follows with the lines the link names (all lines when it names none). A no-op unless the setting is `on_bill`,
 * and for a bill without an order. Idempotent: an item whose cost already equals the price is left alone.
 */
export function followItemCostOnBillPost(ctx: WorkspaceContext, billId: string): { changed: ItemCostChange[] } {
  if (getSetting<string>(ctx, 'purchasing.update_item_cost') !== 'on_bill') return { changed: [] };
  const links = ctx.store.db
    .prepare('SELECT po_id, po_line_ids FROM po_bill_link WHERE workspace_id = ? AND bill_id = ? ORDER BY created_at, po_id')
    .all(ctx.workspaceId, billId) as { po_id: string; po_line_ids: string }[];
  const changed: ItemCostChange[] = [];
  for (const link of links) {
    let ids: string[] = [];
    try {
      const parsed = JSON.parse(link.po_line_ids) as unknown;
      if (Array.isArray(parsed)) ids = parsed.filter((x): x is string => typeof x === 'string');
    } catch {
      ids = [];
    }
    changed.push(...followItemCost(ctx, 'bill', { poId: link.po_id, ...(ids.length > 0 ? { poLineIds: ids } : {}) }).changed);
  }
  return { changed };
}
