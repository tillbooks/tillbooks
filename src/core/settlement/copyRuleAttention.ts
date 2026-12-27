/**
 * G15, `copy_rule_refused` (S20, critic r1 F3): a standing backup or export rule whose last run was refused because the
 * agent it runs as may not see who paid (`settlement.agent_whole_book_copy`, `payerCopy.ts`). A person thinks the book is
 * backed up while it is not. A run that was only skipped or suppressed made no copy and changes nothing. Gone once a run succeeds, the rule is off, or the setting allows the copy. Links to the rules;
 * it settles nothing. One workspace (§H-TENANT), read only.
 */
import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { agentCopyRefused } from './payerCopy.js';

/** Hoisted const, so the audit-vocabulary scraper does not read this provider as an audit emitter. */
const RULE_ENTITY_KIND = 'automation_rule';

function refusedCopyRules(ctx: WorkspaceContext): { id: string; name: string; startedAt: string }[] {
  if (!agentCopyRefused(ctx)) return [];
  return ctx.store.db
    .prepare(
      `SELECT r.id, r.name, x.started_at AS startedAt
         FROM automation_rule r
         JOIN automation_run x ON x.workspace_id = r.workspace_id AND x.id = (
           SELECT l.id FROM automation_run l WHERE l.workspace_id = r.workspace_id AND l.rule_id = r.id AND l.status IN ('ok', 'failed') ORDER BY l.started_at DESC, l.rowid DESC LIMIT 1)
        WHERE r.workspace_id = ? AND r.enabled = 1 AND r.archived = 0
          AND x.action_tool IN ('create_backup', 'export_workspace') AND x.status = 'failed' AND x.error_code = 'setting_locked'
        ORDER BY x.started_at, r.id`,
    )
    .all(ctx.workspaceId) as { id: string; name: string; startedAt: string }[];
}

export const copyRuleRefusedProvider: QueueProvider = {
  queueId: 'copy_rule_refused',
  labelKey: 'attention.queue.copyRuleRefused',
  area: 'system',
  kind: 'do',
  readCapability: 'read_automations',
  rank: 31,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/automations',
  count: (ctx) => refusedCopyRules(ctx).length,
  list: (ctx, opts) =>
    refusedCopyRules(ctx)
      .slice(0, opts.limit)
      .map(
        (r): AttentionItem => ({
          queueId: 'copy_rule_refused',
          entityKind: RULE_ENTITY_KIND,
          entityId: r.id,
          titleKey: 'attention.item.copyRuleRefused.title',
          titleParams: { rule: r.name },
          since: r.startedAt,
          urgency: 'open',
          deepLink: { route: '/automations', params: {} },
          reasonCode: 'agent_whole_book_copy',
        }),
      ),
};
