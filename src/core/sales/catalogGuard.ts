/**
 * D00 S6 (narrowed, round 3): THE WRITER CHECK of the catalog's multi-row writers (`items_bulk_update`,
 * `items_upsert`, `items_import_commit`). A governed seat (the agent, an agent member, a running plugin call) is
 * refused unless the workspace's `catalog` dial level is `auto` (which only a person sets) or the call runs inside an
 * approval replay OF THIS VERB (`withApproving`; a person's approval, a D196 grant or a D209 owner-word approval):
 * the approving action's `action_tool` must be the verb asking, as `approvedDraftFor` in `../settings/settings.ts`
 * reads it (integration critic, MINOR: any running replay used to lift the check for every catalog writer). A person is never
 * routed through the dial. A `go-live` grant does not lift `catalog`.
 *
 * The transport seam drafts an agent's call at `ask` before it reaches the verb; this check is the belt for a caller
 * that bypasses the seam (an embedder calling `action.run`, the plugin bridge). It runs BEFORE the idempotency memo,
 * because `rememberIdempotent` memoises refusals too: a refusal is never stored under the caller's key.
 *
 * The single-row catalog verbs (`create_item`, `update_item`, `price_lists_set_price`, `price_lists_upsert`,
 * `item_set_tracking_mode`) are governed at the seam only, like every other dial family (see "S6 build decisions").
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { isGovernedSeat } from '../access/capability.js';
import { effectiveDialLevel } from '../agent/dial.js';
import { approvingActionIds } from '../agent/approving.js';

export const CATALOG_DIAL = 'catalog';

export function catalogWriterRefusal(ctx: WorkspaceContext, verb: string): Err | null {
  if (!isGovernedSeat(ctx.store, ctx.actor)) return null;
  if (approvedDraftFor(ctx, verb)) return null;
  if (effectiveDialLevel(ctx, CATALOG_DIAL).effective === 'auto') return null;
  return err('catalog_needs_approval', {
    verb,
    dialCapability: CATALOG_DIAL,
    reason: 'an agent drafts a catalog write for a person to approve (dial catalog at ask)',
  });
}

/** Is an approval replay of a drafted call to `verb`, in this workspace, running now? */
function approvedDraftFor(ctx: WorkspaceContext, verb: string): boolean {
  const stmt = ctx.store.db.prepare('SELECT 1 AS p FROM agent_action WHERE workspace_id = ? AND id = ? AND action_tool = ?');
  return approvingActionIds().some((id) => stmt.get(ctx.workspaceId, id, verb) !== undefined);
}
