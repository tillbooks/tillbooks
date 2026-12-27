/**
 * `stock.low_stock_reached` (D01 §12): hand the crossings of one committed write verb to every enabled rule, one
 * occurrence per item. The registry calls it after the commit, never from inside the transaction, for the reason
 * `customization/process/statusEvents.ts` states. The payload keeps `result.lowStockReachedItemId` for every verb, so
 * a rule saved while only `stock_move` emitted the event reads the item of a delivery the same way.
 */
import type { WorkspaceContext } from '../context.js';
import { enabledRulesFor, evaluateAndFire, type ActionInvoker, type AutomationEvent } from '../automation/fire.js';
import { getSetting } from '../settings/settings.js';
import { LOW_STOCK_EVENT, type LowStockCrossing } from './crossingFrame.js';

/** `every_movement` (default) | `manual_movement`: which acts the low-stock event listens to. */
export const LOW_STOCK_FROM_SETTING = 'stock.low_stock_from';

export function dispatchLowStock(
  ctx: WorkspaceContext,
  invoke: ActionInvoker,
  verb: string,
  input: Record<string, unknown>,
  result: Record<string, unknown>,
  crossings: readonly LowStockCrossing[],
): void {
  if (crossings.length === 0) return;
  // A verb that answered with a Vorschlag did not do the act (`fire.ts` `dispatchAutomationEvent`).
  if (result.drafted === true) return;
  const rules = enabledRulesFor(ctx, LOW_STOCK_EVENT);
  if (rules.length === 0) return;
  if (verb !== 'stock_move' && getSetting<string>(ctx, LOW_STOCK_FROM_SETTING) === 'manual_movement') return;
  for (const lowStock of crossings) {
    const ev: AutomationEvent = {
      event: LOW_STOCK_EVENT,
      entityKind: 'item',
      entityId: lowStock.itemId,
      payload: {
        // `stock_move` keeps its own input and answer. Every other verb gets the three paths a rule saved for it reads.
        input: verb === 'stock_move' ? input : { ...input, itemId: lowStock.itemId, locationId: lowStock.locationId },
        result: { ...result, lowStockReachedItemId: lowStock.itemId, ...(verb === 'stock_move' ? {} : { itemOnHand: lowStock.after }) },
        lowStock,
      },
      eventRef: `${LOW_STOCK_EVENT}:${lowStock.itemId}:${lowStock.movementId}`,
      // The payload carries that verb's input and answer, so they are judged as its record (A24 US-A24.15).
      emittedBy: verb,
    };
    for (const rule of rules) evaluateAndFire(ctx, invoke, rule, ev);
  }
}
