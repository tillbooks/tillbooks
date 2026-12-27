/**
 * US-B02.35, THE KOSTENDACH PENDENZ: a project somebody works on whose recorded work reached
 * `billing.ceiling_alert_percent` (80 by default, 0 is off) of what the customer agreed to pay at most, while there is
 * still time to agree more. The figures are the ones `billing_ceiling_status` answers. A pure read; the entity kind is a
 * hoisted const (the audit-vocabulary scraper must not read a provider as an audit emitter).
 */

import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { ceilingsReached } from '../projects/ceiling.js';

const PROJECT_ENTITY_KIND = 'project';
const QUEUE_ID = 'project_ceiling';

function items(ctx: WorkspaceContext): AttentionItem[] {
  return ceilingsReached(ctx).map((p): AttentionItem => ({
    queueId: QUEUE_ID,
    entityKind: PROJECT_ENTITY_KIND,
    entityId: p.id,
    titleKey: p.standing.overMinor > 0 ? 'attention.item.projectCeilingOver.title' : 'attention.item.projectCeiling.title',
    titleParams: { project: `${p.code} ${p.name}`, percent: Math.floor(p.standing.usedBp / 100) },
    since: ctx.clock.now(),
    urgency: p.standing.overMinor > 0 ? 'due' : 'open',
    deepLink: { route: '/projects', params: { project: p.id } },
    reasonCode: p.standing.overMinor > 0 ? 'over' : 'near',
  }));
}

export const projectCeilingProvider: QueueProvider = {
  queueId: QUEUE_ID,
  labelKey: 'attention.queue.projectCeiling',
  area: 'sales',
  kind: 'do',
  readCapability: 'billing.read',
  rank: 27,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/projects',
  count: (ctx: WorkspaceContext): number => items(ctx).length,
  list: (ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] => items(ctx).slice(0, opts.limit),
};
