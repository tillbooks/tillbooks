/**
 * D243 R01 (ka-book-stale), THE QUIET-KASSE REMINDER: queue `cash_book_stale` in the G15 Pendenzen, kind `do`. Off
 * while `cash.stale_days` is 0 (the default). With N > 0, one row per Kasse IN USE (a stored Kasse, or a posted
 * movement on its account in the last 90 days, the count reminder's rule) whose last posted movement lies N or more
 * days before today. A Kasse never moved is not stale: it is not in use. The row leaves by itself with the next
 * entry. The cash book is to be kept "fortlaufend, lückenlos und zeitnah" (BVGer A-5892/2018 E. 2.4.3).
 *
 * A pure read, fenced by `workspace_id` (§H-TENANT); registered in `ATTENTION_PROVIDERS` as one line
 * (`../../attention/providers.ts`).
 */
import type { WorkspaceContext } from '../../context.js';
import type { AttentionItem, QueueProvider } from '../../attention/types.js';
import { getSetting } from '../../settings/settings.js';
import { listRegisters } from '../registers.js';
import { businessDayOf, movementDays } from '../count/day.js';

const QUEUE_ID = 'cash_book_stale';
const ENTITY_KIND = 'cash_register';

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00.000Z`) - Date.parse(`${from}T12:00:00.000Z`)) / 86_400_000);
}

/** The last day with a posted movement on the account, up to `today`, or null. */
function lastMovementDay(ctx: WorkspaceContext, accountId: string, today: string): string | null {
  const row = ctx.store.db
    .prepare(
      `SELECT MAX(e.date) AS d
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? AND e.date <= ?`,
    )
    .get(ctx.workspaceId, accountId, today) as { d: string | null } | undefined;
  return row?.d ?? null;
}

/** The stale Kassen, one item each. Exported for the tests. */
export function staleItems(ctx: WorkspaceContext): AttentionItem[] {
  const days = Number(getSetting<number>(ctx, 'cash.stale_days'));
  if (!Number.isInteger(days) || days <= 0) return [];
  const today = businessDayOf(ctx, ctx.clock.now());
  const items: AttentionItem[] = [];
  for (const r of listRegisters(ctx)) {
    if (r.archived) continue;
    const inUse = !r.implicit || movementDays(ctx, r.ledgerAccountId, addDays(today, -90), today).length > 0;
    if (!inUse) continue;
    const last = lastMovementDay(ctx, r.ledgerAccountId, today);
    if (last === null) continue;
    const quiet = daysBetween(last, today);
    if (quiet < days) continue;
    items.push({
      queueId: QUEUE_ID,
      entityKind: ENTITY_KIND,
      entityId: `${r.id}:${last}`,
      titleKey: 'attention.item.cashBookStale.title',
      titleParams: { register: r.name, since: last, days: quiet },
      since: `${last}T00:00:00.000Z`,
      urgency: 'open',
      deepLink: { route: '/kasse', params: { tab: 'kassenbuch', registerId: r.id } },
      reasonCode: 'cash_book_quiet',
    });
  }
  return items;
}

export const cashBookStaleProvider: QueueProvider = {
  queueId: QUEUE_ID,
  labelKey: 'attention.queue.cashBookStale',
  area: 'accounting',
  kind: 'do',
  readCapability: 'cash.read',
  rank: 42,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/kasse',
  count(ctx: WorkspaceContext): number {
    return staleItems(ctx).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    return staleItems(ctx).slice(0, opts.limit);
  },
};
