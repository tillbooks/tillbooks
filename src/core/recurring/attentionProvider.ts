/**
 * D234 W2, THE SERIEN PENDENZEN (A12 US-A12.22 and US-A12.26). One queue, two kinds of item:
 *  - a Serie whose yearly price clause reached its date (`index_proposal`, armed by the tick): the person confirms
 *    the proposed price (or types the two LIK values) through `update_recurring_schedule.confirmIndex`; until then
 *    nothing changes, and the item stays;
 *  - a Serie flagged by `recurring.unpaid_policy` = `flag`: its latest billed run noted an own invoice overdue past
 *    `recurring.unpaid_days`. It leaves once a later run bills without that note.
 *
 * A pure read, fenced by `workspace_id` (§H-TENANT); it posts nothing and drafts nothing. Registered in
 * `ATTENTION_PROVIDERS` as one line. D234 W3 (US-A12.28, run-failed) adds the third kind: a Serie whose LATEST run row
 * is `failed` or `skipped_locked`, with its code, until a later run settles the period (then it leaves by itself). The
 * Mandat twin is the Mandat queue's failed period (`retainers/attentionProvider.ts`, B04 US-B04.14). The entity kind is a
 * hoisted const (the audit-vocabulary scraper must not read a provider as an audit emitter).
 */

import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { getSetting } from '../settings/settings.js';
import { contractView } from './contract.js';
import { addDays } from './dates.js';
import { workDayOf } from '../time/day.js';

const SCHEDULE_ENTITY_KIND = 'recurring_schedule';
const QUEUE_ID = 'recurring_attention';

interface SerieRow {
  id: string;
  name: string | null;
  contact_name: string | null;
  index_proposal: string | null;
  updated_at: string;
}

function activeSerien(ctx: WorkspaceContext): SerieRow[] {
  return ctx.store.db
    .prepare(
      `SELECT s.id AS id, s.name AS name, c.name AS contact_name, s.index_proposal AS index_proposal, s.updated_at AS updated_at
         FROM recurring_schedule s
         LEFT JOIN contact c ON c.id = s.contact_id AND c.workspace_id = s.workspace_id
        WHERE s.workspace_id = ? AND s.status = 'active' ORDER BY s.created_at, s.id`,
    )
    .all(ctx.workspaceId) as SerieRow[];
}

function label(s: SerieRow): string {
  return s.name ?? s.contact_name ?? s.id;
}

/** D234 W3 (US-A12.28): the Serien whose latest run failed or waits behind a locked period. Paused ones too. */
function failedItems(ctx: WorkspaceContext): AttentionItem[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT s.id AS id, s.name AS name, c.name AS contact_name, r.period_key AS period_key, r.outcome AS outcome,
              r.error AS error, r.ran_at AS ran_at
         FROM recurring_schedule s
         LEFT JOIN contact c ON c.id = s.contact_id AND c.workspace_id = s.workspace_id
         JOIN recurring_run_log r ON r.workspace_id = s.workspace_id AND r.schedule_id = s.id
        WHERE s.workspace_id = ? AND s.status <> 'ended'
          AND r.rowid = (SELECT r2.rowid FROM recurring_run_log r2 WHERE r2.workspace_id = s.workspace_id AND r2.schedule_id = s.id
                          ORDER BY r2.ran_at DESC, r2.rowid DESC LIMIT 1)
          AND r.outcome IN ('failed', 'skipped_locked')
        ORDER BY r.ran_at, s.id`,
    )
    .all(ctx.workspaceId) as { id: string; name: string | null; contact_name: string | null; period_key: string; outcome: string; error: string | null; ran_at: string }[];
  return rows.map(
    (r): AttentionItem => ({
      queueId: QUEUE_ID,
      entityKind: SCHEDULE_ENTITY_KIND,
      entityId: `${r.id}:${r.period_key}:${r.outcome}`,
      titleKey: r.outcome === 'failed' ? 'attention.item.recurringRunFailed.title' : 'attention.item.recurringRunLocked.title',
      titleParams: { serie: r.name ?? r.contact_name ?? r.id, period: r.period_key, code: r.error ?? '' },
      since: r.ran_at,
      urgency: 'due',
      deepLink: { route: '/recurring', params: { schedule: r.id } },
      reasonCode: r.outcome === 'failed' ? (r.error ?? 'failed') : 'period_locked',
    }),
  );
}

/**
 * D234 W3 (US-A12.25): an active Serie whose end date, or whose last invoice by its count, falls within
 * `recurring.ending_soon_days` of today. Once per Serie and end: the item names the end, so a changed end re-arms it.
 */
function endingSoonItems(ctx: WorkspaceContext): AttentionItem[] {
  const today = workDayOf(ctx, ctx.clock.now()); // D254 book's day (owner, 09.12.2026), the tick's own today
  const days = getSetting<number>(ctx, 'recurring.ending_soon_days');
  const horizon = new Date(Date.parse(`${today}T00:00:00Z`) + (Number.isInteger(days) ? days : 30) * 86_400_000).toISOString().slice(0, 10);
  const rows = ctx.store.db
    .prepare(
      `SELECT s.id AS id, s.name AS name, c.name AS contact_name, s.end_date AS end_date, s.next_run_date AS next_run_date,
              s.max_occurrences AS max_occurrences, s.occurrences_done AS occurrences_done, s.updated_at AS updated_at
         FROM recurring_schedule s
         LEFT JOIN contact c ON c.id = s.contact_id AND c.workspace_id = s.workspace_id
        WHERE s.workspace_id = ? AND s.status = 'active' ORDER BY s.created_at, s.id`,
    )
    .all(ctx.workspaceId) as {
    id: string;
    name: string | null;
    contact_name: string | null;
    end_date: string | null;
    next_run_date: string;
    max_occurrences: number | null;
    occurrences_done: number;
    updated_at: string;
  }[];
  const items: AttentionItem[] = [];
  for (const r of rows) {
    const lastByCount = r.max_occurrences !== null && r.max_occurrences - r.occurrences_done === 1 ? r.next_run_date : null;
    const end = r.end_date !== null && r.end_date <= horizon ? r.end_date : lastByCount !== null && lastByCount <= horizon ? lastByCount : null;
    if (end === null || end < today) continue;
    items.push({
      queueId: QUEUE_ID,
      entityKind: SCHEDULE_ENTITY_KIND,
      entityId: `${r.id}:${end}:ending`,
      titleKey: 'attention.item.recurringEndingSoon.title',
      titleParams: { serie: r.name ?? r.contact_name ?? r.id, date: end },
      since: r.updated_at,
      urgency: 'open',
      deepLink: { route: '/recurring', params: { schedule: r.id } },
      reasonCode: 'ending_soon',
    });
  }
  return items;
}

/**
 * D234 W4 (US-A12.24, life-notice): a Serie whose last day to give notice for the running term falls within
 * `recurring.ending_soon_days`. The item names the day, so a renewal (the next term) re-arms it. A reminder only.
 */
function noticeItems(ctx: WorkspaceContext): AttentionItem[] {
  const today = workDayOf(ctx, ctx.clock.now()); // D254 book's day (owner, 09.12.2026), the tick's own today
  const days = getSetting<number>(ctx, 'recurring.ending_soon_days');
  const horizon = addDays(today, typeof days === 'number' ? days : 30);
  const rows = ctx.store.db
    .prepare(
      `SELECT s.id AS id, s.name AS name, c.name AS contact_name, s.notice_days AS notice_days, s.minimum_term_end AS minimum_term_end,
              s.renewal_months AS renewal_months, s.updated_at AS updated_at
         FROM recurring_schedule s
         LEFT JOIN contact c ON c.id = s.contact_id AND c.workspace_id = s.workspace_id
        WHERE s.workspace_id = ? AND s.status = 'active' AND s.minimum_term_end IS NOT NULL AND s.notice_days IS NOT NULL
        ORDER BY s.created_at, s.id`,
    )
    .all(ctx.workspaceId) as { id: string; name: string | null; contact_name: string | null; notice_days: number; minimum_term_end: string; renewal_months: number | null; updated_at: string }[];
  const items: AttentionItem[] = [];
  for (const r of rows) {
    const view = contractView({ noticeDays: r.notice_days, minimumTermEnd: r.minimum_term_end, renewalMonths: r.renewal_months }, today);
    // Past the notice day of a term that does not renew there is nothing left to remind.
    if (view.lastNoticeDay === null || view.lastNoticeDay < today || view.lastNoticeDay > horizon) continue;
    items.push({
      queueId: QUEUE_ID,
      entityKind: SCHEDULE_ENTITY_KIND,
      entityId: `${r.id}:${view.lastNoticeDay}:notice`,
      titleKey: 'attention.item.recurringNoticeDue.title',
      titleParams: { serie: r.name ?? r.contact_name ?? r.id, date: view.lastNoticeDay },
      since: r.updated_at,
      urgency: 'open',
      deepLink: { route: '/recurring', params: { schedule: r.id } },
      reasonCode: 'notice_due',
    });
  }
  return items;
}

/** US-A12.22: the clauses waiting to be confirmed. */
function indexItems(serien: readonly SerieRow[]): AttentionItem[] {
  return serien
    .filter((s) => s.index_proposal !== null)
    .map((s): AttentionItem => {
      let indexDate = '';
      try {
        indexDate = String((JSON.parse(s.index_proposal as string) as { indexDate?: unknown }).indexDate ?? '');
      } catch {
        indexDate = '';
      }
      return {
        queueId: QUEUE_ID,
        entityKind: SCHEDULE_ENTITY_KIND,
        entityId: `${s.id}:${indexDate}:index`,
        titleKey: 'attention.item.recurringIndexDue.title',
        titleParams: { serie: label(s), date: indexDate },
        since: s.updated_at,
        urgency: 'due',
        deepLink: { route: '/recurring', params: { schedule: s.id } },
        reasonCode: 'index_due',
      };
    });
}

/** US-A12.26: the Serien whose latest billed run noted an unpaid own invoice. */
function unpaidItems(ctx: WorkspaceContext, serien: readonly SerieRow[]): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const s of serien) {
    const last = ctx.store.db
      .prepare(
        `SELECT period_key, note, ran_at FROM recurring_run_log
          WHERE workspace_id = ? AND schedule_id = ? AND outcome IN ('drafted', 'issued')
          ORDER BY ran_at DESC, rowid DESC LIMIT 1`,
      )
      .get(ctx.workspaceId, s.id) as { period_key: string; note: string | null; ran_at: string } | undefined;
    if (last === undefined || last.note === null) continue;
    let unpaid: unknown;
    try {
      unpaid = (JSON.parse(last.note) as { unpaidInvoices?: unknown }).unpaidInvoices;
    } catch {
      continue;
    }
    if (!Array.isArray(unpaid) || unpaid.length === 0) continue;
    items.push({
      queueId: QUEUE_ID,
      entityKind: SCHEDULE_ENTITY_KIND,
      entityId: `${s.id}:${last.period_key}:unpaid`,
      titleKey: 'attention.item.recurringUnpaid.title',
      titleParams: { serie: label(s), count: unpaid.length },
      since: last.ran_at,
      urgency: 'open',
      deepLink: { route: '/recurring', params: { schedule: s.id } },
      reasonCode: 'unpaid',
    });
  }
  return items;
}

export const recurringAttentionProvider: QueueProvider = {
  queueId: QUEUE_ID,
  labelKey: 'attention.queue.recurringAttention',
  area: 'sales',
  kind: 'do',
  readCapability: 'read_sales',
  rank: 27,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/recurring',
  count(ctx: WorkspaceContext): number {
    const failed = failedItems(ctx).length;
    const serien = activeSerien(ctx);
    if (serien.length === 0) return failed;
    return failed + indexItems(serien).length + unpaidItems(ctx, serien).length + endingSoonItems(ctx).length + noticeItems(ctx).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    const failed = failedItems(ctx);
    const serien = activeSerien(ctx);
    if (serien.length === 0) return failed.slice(0, opts.limit);
    return [...failed, ...indexItems(serien), ...unpaidItems(ctx, serien), ...endingSoonItems(ctx), ...noticeItems(ctx)].slice(0, opts.limit);
  },
};
