/**
 * D237 (kr-rec-series, kr-rec-catchup), the G15 queue `bill_series`: what a person should see of the recurring supplier
 * bills. A bill the last run could not make (its supplier archived, its account gone) was once told only to whoever ran it;
 * a period that waits for a decision was told to nobody. One row per series and kind; it leaves when a run makes the bill
 * or the periods are decided. The waiting row carries the decision itself, the existing `resolve_bill_series_missed`.
 *
 * A pure read, fenced by `workspace_id` (§H-TENANT); registered in `ATTENTION_PROVIDERS` as one line. The entity kind is
 * a hoisted const (the audit-vocabulary scraper must not read a provider as an audit emitter).
 */
import type { WorkspaceContext } from '../context.js';
import type { AttentionDecisionOption, AttentionItem, QueueProvider } from '../attention/types.js';
import { billSeriesToSettle } from './billSeries.js';

const QUEUE_ID = 'bill_series';
const SERIES_ENTITY_KIND = 'bill_series';
const ROUTE = '/bills';
/** The usual reasons in words of their own; any other is shown by its code. */
const TOLD: Record<string, string> = {
  needs_vendor: 'needsVendor',
  not_found: 'needsVendor',
  needs_account: 'needsAccount',
  needs_tax_code: 'needsTaxCode',
  invalid_tax_code: 'needsTaxCode',
  period_locked: 'periodLocked',
  duplicate_bill: 'duplicateBill',
};

function items(ctx: WorkspaceContext): AttentionItem[] {
  const refused: AttentionItem[] = [];
  const waiting: AttentionItem[] = [];
  for (const s of billSeriesToSettle(ctx)) {
    const first = s.refused[0];
    if (first !== undefined) {
      refused.push({
        queueId: QUEUE_ID,
        entityKind: SERIES_ENTITY_KIND,
        entityId: `${s.id}:refused`,
        titleKey: `attention.item.billSeriesRefused.${TOLD[first.error] ?? 'title'}`,
        titleParams: { series: s.title, period: first.period, code: first.error },
        since: first.day,
        urgency: 'due',
        deepLink: { route: ROUTE, params: {} },
        reasonCode: first.error,
      });
    }
    if (s.waiting.length > 0) {
      const from = s.waiting[0] as string;
      const to = s.waiting[s.waiting.length - 1] as string;
      // A minted key (K1): nobody can claim it first, so a press never gets an older answer. A second press finds nothing left to decide.
      const decide = (id: 'draft' | 'skip', role: 'primary' | 'secondary'): AttentionDecisionOption => ({
        id,
        verb: 'resolve_bill_series_missed',
        labelKey: `attention.option.billSeries.${id}`,
        role,
        input: { billSeriesId: s.id, decision: id, idempotencyKey: `attention:bill_series:${s.id}:${id}:${ctx.ids.next('bsd')}` },
        capability: 'post',
      });
      waiting.push({
        queueId: QUEUE_ID,
        entityKind: SERIES_ENTITY_KIND,
        entityId: `${s.id}:waiting`,
        titleKey: 'attention.item.billSeriesWaiting.title',
        titleParams: { series: s.title, count: s.waiting.length, from, to },
        since: s.since,
        urgency: 'open',
        deepLink: { route: ROUTE, params: {} },
        reasonCode: 'periods_waiting',
        decisionOptions: [decide('draft', 'primary'), decide('skip', 'secondary')],
      });
    }
  }
  // What could not be made is due; what waits for a decision follows. The one that waits longest first (the sort is stable).
  const oldest = (a: AttentionItem, b: AttentionItem): number => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0);
  return [...refused.sort(oldest), ...waiting.sort(oldest)];
}

export const billSeriesProvider: QueueProvider = {
  queueId: QUEUE_ID,
  labelKey: 'attention.queue.billSeries',
  area: 'purchasing',
  kind: 'do',
  readCapability: 'read_master_data',
  rank: 26,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: ROUTE,
  count: (ctx: WorkspaceContext): number => items(ctx).length,
  list: (ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] => items(ctx).slice(0, opts.limit),
};
