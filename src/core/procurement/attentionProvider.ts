/**
 * D236 Einkauf (REQ), THE EINKAUF PENDENZEN. Two queues:
 *  - `requisition_approvals` (ek-req-inbox): the open requisition approvals THIS actor may decide, the same
 *    list `requisition_my_pending_approvals` answers (`pendingApprovalsFor`), so the Studio inbox and
 *    Pendenzen never disagree. The row carries its decision: approve in place (`requisition_approve`).
 *  - `reorder_due` (ek-need-notify, `purchasing.reorder_notify`, off by default): one row per item below its
 *    reorder point that is not on order yet, until it is ordered (a draft counts) or dismissed.
 *
 * Pure reads, fenced by `workspace_id` (§H-TENANT); they post nothing and draft nothing. Registered in
 * `ATTENTION_PROVIDERS` as one line each. The entity kinds are hoisted consts (the audit-vocabulary scraper
 * must not read a provider as an audit emitter).
 */

import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { getSetting } from '../settings/settings.js';
import { pendingApprovalsFor } from './requisition.js';
import { reorderLines } from './reorder.js';
import { bookToday } from '../time/day.js';

const REQUISITION_ENTITY_KIND = 'requisition';
const ITEM_ENTITY_KIND = 'item';
const APPROVALS_QUEUE = 'requisition_approvals';
const REORDER_QUEUE = 'reorder_due';

function approvalItems(ctx: WorkspaceContext): AttentionItem[] {
  const today = bookToday(ctx);
  return pendingApprovalsFor(ctx, ctx.actor ?? 'unknown').map((t): AttentionItem => ({
    queueId: APPROVALS_QUEUE,
    entityKind: REQUISITION_ENTITY_KIND,
    entityId: t.requisitionId,
    titleKey: 'attention.item.requisitionApproval.title',
    titleParams: { number: t.number },
    // A request nobody has a price for states no amount, never 0.00.
    ...(t.totalEstimatedRappen === null ? {} : { amountMinor: t.totalEstimatedRappen, currency: t.currency }),
    since: t.createdAt,
    dueAt: t.neededBy,
    urgency: t.neededBy < today ? 'overdue' : t.urgency === 'normal' ? 'open' : 'due',
    deepLink: { route: '/requisitions', params: { requisition: t.requisitionId } },
    reasonCode: t.urgency,
    proposedBy: t.requesterId,
    decisionOptions: [
      {
        id: 'approve',
        verb: 'requisition_approve',
        labelKey: 'attention.option.requisitionApprove',
        role: 'primary',
        input: { requisitionId: t.requisitionId, taskId: t.taskId },
        capability: 'manage_master_data',
      },
      {
        id: 'open',
        verb: null,
        labelKey: 'attention.option.requisitionOpen',
        role: 'link',
        input: {},
        deepLink: { route: '/requisitions', params: { requisition: t.requisitionId } },
      },
    ],
  }));
}

export const requisitionApprovalsProvider: QueueProvider = {
  queueId: APPROVALS_QUEUE,
  labelKey: 'attention.queue.requisitionApprovals',
  area: 'purchasing',
  kind: 'do',
  readCapability: 'read_master_data',
  rank: 27,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/requisitions',
  count(ctx: WorkspaceContext): number {
    return pendingApprovalsFor(ctx, ctx.actor ?? 'unknown').length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    return approvalItems(ctx).slice(0, opts.limit);
  },
};

function reorderItems(ctx: WorkspaceContext): AttentionItem[] {
  if (getSetting<boolean>(ctx, 'purchasing.reorder_notify') !== true) return [];
  const now = ctx.clock.now();
  return reorderLines(ctx)
    .filter((l) => !l.dismissed && l.incomingQty === 0)
    .map((l): AttentionItem => ({
      queueId: REORDER_QUEUE,
      entityKind: ITEM_ENTITY_KIND,
      entityId: [l.itemId, l.locationId ?? l.warehouseId].filter((x) => x !== null).join(':'),
      titleKey: 'attention.item.reorderDue.title',
      titleParams: { item: l.warehouseName === null ? l.itemName : `${l.itemName}, ${l.warehouseName}`, onHand: l.onHandQty, point: l.levelQty, qty: l.suggestedQty },
      since: now,
      urgency: l.onHandQty <= 0 ? 'due' : 'open',
      deepLink: { route: '/requisitions', params: { tab: 'reorder' } },
      reasonCode: l.supplierContactId === null ? 'no_supplier' : 'below_point',
    }));
}

export const reorderDueProvider: QueueProvider = {
  queueId: REORDER_QUEUE,
  labelKey: 'attention.queue.reorderDue',
  area: 'purchasing',
  kind: 'do',
  readCapability: 'read_master_data',
  rank: 28,
  freshness: 'live',
  dismissal: 'module_dismiss',
  deepLinkRoute: '/requisitions',
  count(ctx: WorkspaceContext): number {
    return reorderItems(ctx).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    return reorderItems(ctx).slice(0, opts.limit);
  },
};
