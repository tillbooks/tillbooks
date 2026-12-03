/**
 * D236 Einkauf (slice C2), three Einkauf Pendenzen, each off by default and each a pure read fenced by `workspace_id`
 * (§H-TENANT). Registered in `ATTENTION_PROVIDERS` as one line each. The entity kinds are hoisted consts (the
 * audit-vocabulary scraper must not read a provider as an audit emitter).
 *
 *  - `po_overdue` (ek-send-reminder, `purchasing.overdue_event`): an order the daily `po_overdue_scan` reported
 *    overdue for its current expected date. One row per order and date, so a replayed scan never doubles it.
 *  - `import_vat_expected` (ek-ch-import-goods, `purchasing.import_vat_reminder`): goods from abroad received without
 *    their Einfuhrsteuer proof yet.
 *  - `bezug_threshold` (ek-ch-bezug-threshold, `purchasing.bezug_threshold_check`): a book not registered for MWST
 *    whose services from abroad exceed CHF 10'000 in a calendar year (MWSTG Art. 45 Abs. 2 lit. b).
 */

import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { bezugThresholdHits, importVatExpected, poOverdueReported } from './swissForms.js';

const PO_ENTITY_KIND = 'po';
const WORKSPACE_ENTITY_KIND = 'workspace';
const OVERDUE_QUEUE = 'po_overdue';
const IMPORT_QUEUE = 'import_vat_expected';
const BEZUG_QUEUE = 'bezug_threshold';

function overdueItems(ctx: WorkspaceContext): AttentionItem[] {
  return poOverdueReported(ctx).map(
    (r): AttentionItem => ({
      queueId: OVERDUE_QUEUE,
      entityKind: PO_ENTITY_KIND,
      entityId: r.poId,
      titleKey: 'attention.item.poOverdue.title',
      titleParams: { number: r.number, expectedOn: r.expectedOn },
      since: r.expectedOn,
      dueAt: r.expectedOn,
      urgency: 'overdue',
      deepLink: { route: '/purchasing', params: { po: r.poId } },
      reasonCode: 'delivery_overdue',
    }),
  );
}

export const poOverdueProvider: QueueProvider = {
  queueId: OVERDUE_QUEUE,
  labelKey: 'attention.queue.poOverdue',
  area: 'purchasing',
  kind: 'do',
  readCapability: 'read_master_data',
  rank: 29,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/purchasing',
  count(ctx: WorkspaceContext): number {
    return poOverdueReported(ctx).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    return overdueItems(ctx).slice(0, opts.limit);
  },
};

function importItems(ctx: WorkspaceContext): AttentionItem[] {
  return importVatExpected(ctx).map(
    (r): AttentionItem => ({
      queueId: IMPORT_QUEUE,
      entityKind: PO_ENTITY_KIND,
      entityId: r.poId,
      titleKey: 'attention.item.importVatExpected.title',
      titleParams: { number: r.number },
      since: r.firstReceivedAt,
      urgency: 'open',
      deepLink: { route: '/goods-receipts', params: { po: r.poId } },
      reasonCode: r.incoterm === null ? 'no_incoterm' : 'buyer_imports',
    }),
  );
}

export const importVatExpectedProvider: QueueProvider = {
  queueId: IMPORT_QUEUE,
  labelKey: 'attention.queue.importVatExpected',
  area: 'accounting',
  kind: 'do',
  readCapability: 'read_master_data',
  rank: 29,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/goods-receipts',
  count(ctx: WorkspaceContext): number {
    return importVatExpected(ctx).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    return importItems(ctx).slice(0, opts.limit);
  },
};

function bezugItems(ctx: WorkspaceContext): AttentionItem[] {
  return bezugThresholdHits(ctx).map(
    (s): AttentionItem => ({
      queueId: BEZUG_QUEUE,
      entityKind: WORKSPACE_ENTITY_KIND,
      entityId: `${ctx.workspaceId}:${s.year}`,
      titleKey: 'attention.item.bezugThreshold.title',
      titleParams: { year: s.year },
      amountMinor: s.totalRappen,
      currency: 'CHF',
      since: s.bills[s.bills.length - 1]?.date ?? `${s.year}-01-01`,
      urgency: 'due',
      deepLink: { route: '/bills', params: {} },
      reasonCode: 'bezug_threshold_exceeded',
    }),
  );
}

export const bezugThresholdProvider: QueueProvider = {
  queueId: BEZUG_QUEUE,
  labelKey: 'attention.queue.bezugThreshold',
  area: 'accounting',
  kind: 'do',
  readCapability: 'read_master_data',
  rank: 29,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/bills',
  count(ctx: WorkspaceContext): number {
    return bezugThresholdHits(ctx).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    return bezugItems(ctx).slice(0, opts.limit);
  },
};
