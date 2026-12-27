/**
 * D236 ek-use-item-cost (decision 11, e11): does a purchase change the item's purchase price?
 *
 * `purchasing.update_item_cost` (human only, money path) is `off` by default: a purchase never changes
 * the item. `on_receipt`, `on_bill` and `on_send` name the ONE moment that may: the goods receipt, the
 * supplier bill matched to the order, or the send of the order. `followItemCost` is the function each of
 * those three paths calls with its own trigger; it does nothing unless the setting names that trigger.
 *
 * What it writes: for each item line of the order (or the named lines), the cost of ONE MAIN UNIT: the line's
 * CHF base total (H-FX: a EUR order writes its converted value) divided by its quantity times its purchase
 * factor, so a carton of 12 at 10.00 costs 0.8333 a piece and never 10.00. The item card holds whole Rappen
 * (`cost_price_minor`, 0.83, through D00's own `updateItem`, every item rule holds); the exact cost, 20.00 for
 * 24 pieces, is kept beside it (`cost_exact_minor` / `cost_exact_milli`, read by `itemCost.ts`), in the audit
 * row and in the answer (`exact: false` says the card is rounded). One audit-chain row per changed item names
 * the order. An item whose cost already equals the price, exactly, is left alone, so a repeated call changes
 * nothing. A free-text line (no item) is skipped. §H-TENANT: the order, its lines
 * and the items are read in this workspace only.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { updateItem } from '../sales/item.js';
import { appendAuditLog } from '../ledger/auditLog.js';
import { costMinorOf, itemCostPrice } from './itemCost.js';
import type { ItemCostRow } from './itemCost.js';
import { factorOf, priceOf, samePrice } from './orderUnit.js';
import { lineMoneyOf, MILLI } from './poLineMath.js';
import type { PoLineRow } from './poShared.js';

export type ItemCostTrigger = 'receipt' | 'bill' | 'send';

export interface ItemCostChange {
  itemId: string;
  fromMinor: number | null;
  /** The cost of one main unit in whole Rappen, what the item card holds. */
  toMinor: number;
  /** The exact cost: `valueMinor` for `qtyMilli` thousandths of the main unit. */
  valueMinor: number;
  qtyMilli: number;
  /** false: `toMinor` is rounded, the exact cost is the ratio beside it. */
  exact: boolean;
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
      `SELECT l.*, i.cost_price_minor, i.cost_exact_minor, i.cost_exact_milli
         FROM po_line l
         JOIN item i ON i.workspace_id = l.workspace_id AND i.id = l.item_id
        WHERE l.workspace_id = ? AND l.po_id = ? AND l.item_id IS NOT NULL
        ORDER BY l.sort, l.id`,
    )
    .all(ctx.workspaceId, input.poId) as (PoLineRow & ItemCostRow & { item_id: string; purchase_factor: number | null })[];
  const wanted = input.poLineIds === undefined ? null : new Set(input.poLineIds);
  const changed: ItemCostChange[] = [];
  const done = new Set<string>();
  // The LAST line of an item wins when an order holds it twice (the price the order ends on).
  for (const l of [...lines].reverse()) {
    if (wanted !== null && !wanted.has(l.id)) continue;
    if (done.has(l.item_id)) continue;
    done.add(l.item_id);
    const m = lineMoneyOf(l);
    const qtyMilli = m.qtyMilli * factorOf(l.purchase_factor);
    // A free sample (0.00) says nothing about what the item costs.
    if (qtyMilli <= 0 || m.lineTotalBaseRappen === 0) continue;
    const cost = priceOf(m.lineTotalBaseRappen, qtyMilli);
    const toMinor = costMinorOf(cost);
    if (l.cost_price_minor === toMinor && samePrice(itemCostPrice(l), cost)) continue;
    if (l.cost_price_minor !== toMinor) {
      const r = updateItem(ctx, { itemId: l.item_id, patch: { costPriceMinor: toMinor } });
      if (!r.ok) continue;
    }
    ctx.store.db
      .prepare('UPDATE item SET cost_exact_minor = ?, cost_exact_milli = ? WHERE workspace_id = ? AND id = ?')
      .run(m.lineTotalBaseRappen, qtyMilli, ctx.workspaceId, l.item_id);
    const exact = samePrice(priceOf(toMinor, MILLI), cost);
    appendAuditLog(
      { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
      {
        entityKind: 'item',
        entityId: l.item_id,
        action: `cost_price from purchase order ${input.poId} at ${trigger}: ${l.cost_price_minor ?? 'none'} -> ${toMinor}${exact ? '' : ` (exactly ${m.lineTotalBaseRappen} for ${qtyMilli / MILLI} main units)`}`,
        actor: ctx.actor,
        at: ctx.clock.now(),
      },
    );
    changed.push({ itemId: l.item_id, fromMinor: l.cost_price_minor, toMinor, valueMinor: m.lineTotalBaseRappen, qtyMilli, exact, poLineId: l.id });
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
