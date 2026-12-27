/**
 * WHOSE COPY OF THE BOOK NAMES WHO PAID (security audit 12.2026, S20, D319). A backup or an export carries the payers of
 * the settlement events in clear, and an agent on the same computer reads the file it is handed.
 */
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { agentSeesEmail } from './entryText.js';

/** Whether a seat that may not see payers copies a book that holds them: `allow` (default, the owner's answer, D319) | `refuse`. */
export const AGENT_COPY_SETTING = 'settlement.agent_whole_book_copy';

/** Is a whole copy of this book refused to its agent seats? The same for every reader who asks. */
export function agentCopyRefused(ctx: WorkspaceContext): boolean {
  if (agentSeesEmail(ctx) || getSetting<string>(ctx, AGENT_COPY_SETTING) === 'allow') return false;
  return (
    ctx.store.db
      .prepare('SELECT 1 AS p FROM settlement_event WHERE workspace_id = @ws UNION ALL SELECT 1 FROM settlement_feed_event WHERE workspace_id = @ws LIMIT 1')
      .get({ ws: ctx.workspaceId }) !== undefined
  );
}
