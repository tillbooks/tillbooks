/**
 * D243 R02 (ka-count-frequency), THE COUNT REMINDER: queue `cash_count_due` in the G15 Pendenzen, kind `do`. One row
 * per Kasse IN USE (a stored Kasse, or a posted movement on its account in the last 90 days: n36, a book that never
 * opens the Kasse sees nothing) with no count in the current period of `cash.count_frequency` (daily, weekly from
 * Monday, monthly; `never` shows nothing). The row leaves by itself once a count of the period is stored. A pure
 * read, fenced by `workspace_id`; registered in `ATTENTION_PROVIDERS` as one line (`../../attention/providers.ts`).
 */
import type { WorkspaceContext } from '../../context.js';
import type { AttentionItem, QueueProvider } from '../../attention/types.js';
import { listRegisters } from '../registers.js';
import { cashSetting } from '../settings.js';
import { businessDayOf, movementDays } from './day.js';
import { standingCountsBetween } from './standing.js';

const QUEUE_ID = 'cash_count_due';
const ENTITY_KIND = 'cash_register';

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The first day of the current count period, or null for `never`. */
export function countPeriodStart(frequency: string, today: string): string | null {
  if (frequency === 'daily') return today;
  if (frequency === 'weekly') {
    const dow = new Date(`${today}T12:00:00.000Z`).getUTCDay();
    return addDays(today, -((dow + 6) % 7));
  }
  if (frequency === 'monthly') return `${today.slice(0, 7)}-01`;
  return null;
}

function dueItems(ctx: WorkspaceContext): AttentionItem[] {
  const frequency = String(cashSetting<string>(ctx, 'cash.count_frequency'));
  const today = businessDayOf(ctx, ctx.clock.now());
  const start = countPeriodStart(frequency, today);
  if (start === null) return [];
  const items: AttentionItem[] = [];
  for (const r of listRegisters(ctx)) {
    const inUse = !r.implicit || movementDays(ctx, r.ledgerAccountId, addDays(today, -90), today).length > 0;
    if (!inUse) continue;
    // D248: a STANDING count of the period ends the reminder; a reversed count counted nothing (`./standing.ts`).
    if (!r.implicit && standingCountsBetween(ctx, r.id, start, today).length > 0) continue;
    items.push({
      queueId: QUEUE_ID,
      entityKind: ENTITY_KIND,
      entityId: `${r.id}:${start}`,
      titleKey: 'attention.item.cashCountDue.title',
      titleParams: { register: r.name, since: start, frequency },
      since: `${start}T00:00:00.000Z`,
      urgency: frequency === 'daily' ? 'due' : 'open',
      deepLink: { route: '/kasse', params: { tab: 'kassensturz', registerId: r.id } },
      reasonCode: `count_${frequency}`,
    });
  }
  return items;
}

export const cashCountDueProvider: QueueProvider = {
  queueId: QUEUE_ID,
  labelKey: 'attention.queue.cashCountDue',
  area: 'accounting',
  kind: 'do',
  readCapability: 'read_books',
  rank: 41,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/kasse',
  count(ctx: WorkspaceContext): number {
    return dueItems(ctx).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    return dueItems(ctx).slice(0, opts.limit);
  },
};
