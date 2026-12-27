/**
 * G04 item 18: the Pendenz of the agent's rights a restore switched off. ONE row while anything waits, because it is one decision to look
 * at; how many rights it is about stands in its title, those the reader may not read included, as the list's `notShown` says it. It is
 * a person's (`human_only`), so no agent finds it in its feed, and it is told to nobody who could read none of the rights elsewhere.
 */
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import type { WorkspaceContext } from '../context.js';
import { openPowerCount, openPowersSince, personOnly, POWER_READ_RIGHT, readableOpenKinds } from './restoredPowers.js';

const QUEUE = 'restored_agent_powers';
/** Hoisted: the audit-vocabulary scraper must not read a provider as an audit emitter. */
const ENTITY_KIND = 'restored_agent_powers';
const ROUTE = '/attention';

export const restoredAgentPowersProvider: QueueProvider = {
  queueId: QUEUE,
  labelKey: 'attention.queue.restoredAgentPowers',
  area: 'system',
  kind: 'do',
  first: true,
  readCapability: POWER_READ_RIGHT.setting,
  // The list verb itself wants `read_master_data`; without it the line would open on nothing.
  mayRead: (ctx) => personOnly(ctx) === undefined && ctx.capabilities.assert(POWER_READ_RIGHT.setting).ok && readableOpenKinds(ctx).length > 0,
  rank: 4,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: ROUTE,
  count: (ctx: WorkspaceContext): number => (openPowerCount(ctx) > 0 ? 1 : 0),
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    const count = openPowerCount(ctx);
    if (count === 0 || opts.limit < 1) return [];
    return [
      {
        queueId: QUEUE,
        entityKind: ENTITY_KIND,
        entityId: `${ctx.workspaceId}:restored-agent-powers`,
        titleKey: 'attention.item.restoredAgentPowers.title',
        titleParams: { count },
        subtitleKey: 'attention.item.restoredAgentPowers.since',
        since: openPowersSince(ctx) ?? ctx.clock.now(),
        urgency: 'open',
        deepLink: { route: ROUTE, params: { open: QUEUE } },
      },
    ];
  },
};
