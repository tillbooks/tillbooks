/**
 * D343 (C00 US-C00.38), THE CREDIT LIMITS THAT WAIT FOR A SECOND PERSON, in "Zu erledigen": the requests THIS actor may
 * decide, with the decision in the row. The person who asked does not see their own here (the contact shows it as
 * waiting), nor does an agent seat, because neither may agree. A pure read, fenced by `workspace_id` (§H-TENANT).
 */

import { isGovernedSeat, samePerson } from '../access/capability.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import type { WorkspaceContext } from '../context.js';
import { baseCurrencyOf } from '../fx/rates.js';

const LIMIT_ENTITY_KIND = 'contact_limit_change';
const QUEUE = 'credit_limit_requests';
const ROUTE = '/contacts';

interface WaitingLimit {
  id: string;
  contact_id: string;
  name: string | null;
  limit_minor: number | null;
  asked_by: string;
  asked_at: string;
}

function waitingFor(ctx: WorkspaceContext): WaitingLimit[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT r.id, r.contact_id, c.name, r.limit_minor, r.asked_by, r.asked_at
         FROM contact_limit_change r JOIN contact c ON c.workspace_id = r.workspace_id AND c.id = r.contact_id
        WHERE r.workspace_id = ? AND r.status = 'pending' ORDER BY r.asked_at, r.rowid`,
    )
    .all(ctx.workspaceId) as WaitingLimit[];
  if (rows.length === 0 || isGovernedSeat(ctx.store, ctx.actor)) return [];
  return rows.filter((r) => !samePerson(ctx.store, ctx.workspaceId, r.asked_by, ctx.actor));
}

function itemOf(ctx: WorkspaceContext, r: WaitingLimit): AttentionItem {
  const contact = { route: ROUTE, params: { contact: r.contact_id } };
  const decide = (id: 'accept' | 'reject', labelKey: string, role: 'primary' | 'secondary') =>
    ({ id, verb: 'contacts_decide_credit_limit', labelKey, role, input: { requestId: r.id, decision: id }, capability: 'manage_master_data' }) as const;
  return {
    queueId: QUEUE,
    entityKind: LIMIT_ENTITY_KIND,
    entityId: r.id,
    titleKey: r.limit_minor === null ? 'attention.item.creditLimitRequest.titleNone' : 'attention.item.creditLimitRequest.title',
    titleParams: { name: r.name ?? '' },
    ...(r.limit_minor === null ? {} : { amountMinor: r.limit_minor, currency: baseCurrencyOf(ctx) }),
    since: r.asked_at,
    urgency: 'open',
    deepLink: contact,
    reasonCode: 'higher_limit',
    proposedBy: r.asked_by,
    decisionOptions: [
      decide('accept', 'attention.option.creditLimitAccept', 'primary'),
      decide('reject', 'attention.option.creditLimitReject', 'secondary'),
      { id: 'open', verb: null, labelKey: 'attention.option.creditLimitOpen', role: 'link', input: {}, deepLink: contact },
    ],
  };
}

export const creditLimitRequestsProvider: QueueProvider = {
  queueId: QUEUE,
  labelKey: 'attention.queue.creditLimitRequests',
  area: 'sales',
  kind: 'do',
  readCapability: 'read_master_data',
  rank: 29,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: ROUTE,
  count(ctx: WorkspaceContext): number {
    return waitingFor(ctx).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    return waitingFor(ctx)
      .slice(0, opts.limit)
      .map((r) => itemOf(ctx, r));
  },
};
