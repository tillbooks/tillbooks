/**
 * One draft, two people (A02 §2, `draft_changed`): what a draft holds now, as a short fingerprint, and the refusal
 * of a change made from an older view of it.
 *
 * A draft is replaced whole by `save_draft` and by the post that promotes it, so whoever saves from an older view
 * takes away what somebody else typed. `get_entry` therefore names the draft's version, and save, post and delete
 * take it back as `draftVersion`: another version refuses. A caller that names none is refused where the draft was
 * last written by somebody else (`ledger.draft_check` = `others`, the default) or always (`always`).
 */
import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { getSetting } from '../settings/settings.js';

/** The version of a draft: the same content is the same version. Null for a posted entry or none of this workspace. */
export function draftVersionOf(ctx: WorkspaceContext, entryId: string): string | null {
  const entry = ctx.store.db
    .prepare("SELECT date, ref, description FROM journal_entry WHERE workspace_id = ? AND id = ? AND status = 'draft'")
    .raw()
    .get(ctx.workspaceId, entryId);
  if (entry === undefined) return null;
  const lines = ctx.store.db
    .prepare(
      `SELECT l.account_id, l.cost_center_id, l.debit_minor, l.credit_minor, l.currency, l.tax_code, l.tax_base_minor, l.tax_amount_minor,
              l.supply_date, l.ic_partner_company, l.project_id
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND l.entry_id = ? ORDER BY l.rowid`,
    )
    .raw()
    .all(ctx.workspaceId, entryId);
  return createHash('sha256').update(JSON.stringify([entry, lines])).digest('hex').slice(0, 24);
}

/** Who filed the Vorschlag being released, and when: it carries that seat's view of the draft at that moment. */
function filedBy(ctx: WorkspaceContext): { actor: string; created_at: string } | undefined {
  if (ctx.origin?.kind !== 'release') return undefined;
  return ctx.store.db.prepare('SELECT actor, created_at FROM agent_action WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, ctx.origin.actionId) as { actor: string; created_at: string } | undefined;
}

/** The refusal of a save, a post or a deletion that would take somebody else's change of this draft away, else null. */
export function draftRefusal(ctx: WorkspaceContext, input: { entryId?: string; draftVersion?: unknown }): Err | null {
  if (input.draftVersion !== undefined && (typeof input.draftVersion !== 'string' || input.draftVersion === '')) return err('invalid_input', { field: 'draftVersion' });
  if (input.entryId === undefined) return null;
  const draft = ctx.store.db.prepare("SELECT created_by, created_at FROM journal_entry WHERE workspace_id = ? AND id = ? AND status = 'draft'").get(ctx.workspaceId, input.entryId) as
    | { created_by: string | null; created_at: string }
    | undefined;
  if (draft === undefined) return null;
  const changed = (reason: 'other_version' | 'version_missing', more: { setting?: string } = {}): Err =>
    err('draft_changed', { entryId: input.entryId, reason, hint: 'read get_entry again and send its draftVersion', ...more });
  if (input.draftVersion !== undefined) return input.draftVersion === draftVersionOf(ctx, input.entryId) ? null : changed('other_version');
  const filed = filedBy(ctx);
  if (draft.created_by !== (filed?.actor ?? ctx.actor)) return changed('version_missing');
  // Its own seat went on writing after it filed: what was filed is the older view.
  if (filed !== undefined && draft.created_at > filed.created_at) return changed('other_version');
  // The setting is named only here, where it decides.
  return getSetting<string>(ctx, 'ledger.draft_check') === 'always' ? changed('version_missing', { setting: 'ledger.draft_check' }) : null;
}
