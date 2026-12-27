/**
 * A47 (US-A47.4), the G15 queue `supplier_prepayments_open`: the Anzahlungen to suppliers that have stood open longer than
 * `bills.prepayment_review_days` (180 by default, 0 off). Nobody delivers against them any more, or their bill was booked
 * without them: set them off, ask for the money back, or write them off. One row for all of them with their number and
 * what they still stand for in francs; it leaves when none is that old.
 *
 * A pure read, fenced by `workspace_id` (§H-TENANT); it books nothing. Registered in `ATTENTION_PROVIDERS` as one line. The
 * entity kind is a hoisted const (the audit-vocabulary scraper must not read a provider as an audit emitter).
 */
import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { getSetting } from '../settings/settings.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { bookToday } from '../time/day.js';
import { prepaymentUsedMinor } from './prepaymentFacts.js';

const QUEUE_ID = 'supplier_prepayments_open';
const PREPAYMENT_ENTITY_KIND = 'supplier_prepayment';
const ROUTE = '/bills';

function items(ctx: WorkspaceContext): AttentionItem[] {
  const days = Number(getSetting<number>(ctx, 'bills.prepayment_review_days'));
  if (!Number.isInteger(days) || days <= 0) return [];
  const lastDay = new Date(Date.parse(`${bookToday(ctx)}T00:00:00.000Z`) - days * 86_400_000).toISOString().slice(0, 10);
  const old = (
    ctx.store.db
      .prepare(
        `SELECT id, prepayment_date AS day, COALESCE(base_amount_minor, amount_minor) AS base, amount_minor AS amount FROM supplier_prepayment
          WHERE workspace_id = ? AND status = 'posted' AND prepayment_date < ? ORDER BY prepayment_date, rowid`,
      )
      .all(ctx.workspaceId, lastDay) as { id: string; day: string; base: number; amount: number }[]
  ).filter((p) => p.amount > prepaymentUsedMinor(ctx, p.id));
  const oldest = old[0];
  if (oldest === undefined) return [];
  return [
    {
      queueId: QUEUE_ID,
      entityKind: PREPAYMENT_ENTITY_KIND,
      entityId: 'open_too_long',
      titleKey: old.length === 1 ? 'attention.item.supplierPrepaymentsOpen.one' : 'attention.item.supplierPrepaymentsOpen.title',
      titleParams: { count: old.length, since: oldest.day, days },
      amountMinor: old.reduce((n, p) => n + p.base - prepaymentUsedMinor(ctx, p.id, undefined, 'base'), 0),
      currency: baseCurrencyOf(ctx),
      since: `${oldest.day}T00:00:00.000Z`,
      urgency: 'open',
      deepLink: { route: ROUTE, params: { tab: 'prepayments' } },
      reasonCode: 'prepayment_open_long',
    },
  ];
}

export const supplierPrepaymentsOpenProvider: QueueProvider = {
  queueId: QUEUE_ID,
  labelKey: 'attention.queue.supplierPrepaymentsOpen',
  area: 'purchasing',
  kind: 'note',
  readCapability: 'read_books',
  rank: 27,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: ROUTE,
  count: (ctx: WorkspaceContext): number => items(ctx).length,
  list: (ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] => items(ctx).slice(0, opts.limit),
};
