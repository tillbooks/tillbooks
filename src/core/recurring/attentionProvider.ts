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
 * hoisted const (the audit-vocabulary scraper must not read a provider as an audit emitter). US-A12.10 adds the Serie with a
 * one-off line only a person can answer for (`nextOnlyOpen`); it leaves with the answer, `update_recurring_schedule.oneOffOpen`.
 * US-A12.29 adds the invoice a Serie was to mail and did not.
 * US-A12.38 adds the draft no run will issue any more: its own first period is past, and its periods count as drafted.
 */

import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { getSetting } from '../settings/settings.js';
import { contractView } from './contract.js';
import { addDays } from './dates.js';
import { renewalsSoon } from './renewal.js';
import { workDayOf } from '../time/day.js';
import { openOneOffs } from './recurring.js';
import { heldSerien, unsentInvoices, type SendHeld } from './autoSend.js';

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
      titleKey:
        r.outcome !== 'failed'
          ? 'attention.item.recurringRunLocked.title'
          : r.error === 'contact_erased' // US-C00.6: this one is not fixed by trying again, the series has to end.
            ? 'attention.item.recurringRunErased.title'
            : 'attention.item.recurringRunFailed.title',
      titleParams: { serie: r.name ?? r.contact_name ?? r.id, period: r.period_key, code: r.error ?? '' },
      since: r.ran_at,
      urgency: 'due',
      deepLink: { route: '/recurring', params: { schedule: r.id } },
      reasonCode: r.outcome === 'failed' ? (r.error ?? 'failed') : 'period_locked',
    }),
  );
}

/** US-A12.10: the Serien whose one-off lines the book cannot place, paused ones too: they are on no coming invoice until a person says. */
function openOneOffItems(ctx: WorkspaceContext): AttentionItem[] {
  return openOneOffs(ctx).map(
    (r): AttentionItem => ({
      queueId: QUEUE_ID,
      entityKind: SCHEDULE_ENTITY_KIND,
      entityId: `${r.id}:one_off_open`,
      titleKey: 'attention.item.recurringOneOffOpen.title',
      titleParams: { serie: r.label, count: r.count },
      since: r.since,
      urgency: 'due',
      deepLink: { route: '/recurring', params: { schedule: r.id } },
      reasonCode: 'one_off_open',
    }),
  );
}

/**
 * US-A12.38: a Serie that issues by itself, and a draft of its runs it has gone past (a resume that skipped, a new start day,
 * an end). A draft a run made for a person to look at (`recurring.auto_generate`) is none of these. Its periods are not billed
 * again, so the money waits until a person issues or discards the draft; then the item leaves.
 */
function draftBehindItems(ctx: WorkspaceContext): AttentionItem[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT s.id AS id, s.name AS name, c.name AS contact_name, d.id AS document_id, p.head_key AS head, MIN(p.made_at) AS made_at
         FROM recurring_draft_period p
         JOIN recurring_schedule s ON s.workspace_id = p.workspace_id AND s.id = p.schedule_id
         JOIN document d ON d.workspace_id = p.workspace_id AND d.id = p.document_id AND d.status = 'draft'
         LEFT JOIN contact c ON c.id = s.contact_id AND c.workspace_id = s.workspace_id
        WHERE p.workspace_id = ? AND s.auto_issue = 1 AND (p.head_key < s.next_run_date OR s.status = 'ended')
          AND NOT EXISTS (SELECT 1 FROM recurring_run_log r WHERE r.workspace_id = p.workspace_id AND r.schedule_id = p.schedule_id
                           AND r.period_key = p.head_key AND r.document_id = p.document_id AND r.outcome = 'drafted')
        GROUP BY s.id, d.id, p.head_key
        ORDER BY made_at, d.id`,
    )
    .all(ctx.workspaceId) as { id: string; name: string | null; contact_name: string | null; document_id: string; head: string; made_at: string }[];
  return rows.map(
    (r): AttentionItem => ({
      queueId: QUEUE_ID,
      entityKind: SCHEDULE_ENTITY_KIND,
      entityId: `${r.id}:${r.document_id}:draft_behind`,
      titleKey: 'attention.item.recurringDraftBehind.title',
      titleParams: { serie: r.name ?? r.contact_name ?? r.id, period: r.head },
      since: r.made_at,
      urgency: 'due',
      deepLink: { route: '/recurring', params: { schedule: r.id } },
      reasonCode: 'draft_behind',
    }),
  );
}

/** Why an invoice waits, by its title. The rest is a mail that did not leave: `recurringUnsent`. */
const WAITS_TITLE: Readonly<Record<Exclude<SendHeld, 'nobody_allowed'> | 'send_outcome_unknown' | 'send_running', string>> = {
  no_sent_invoice: 'attention.item.recurringSendFirst.title',
  previous_not_sent: 'attention.item.recurringSendPrevious.title',
  customer_differs: 'attention.item.recurringSendCustomer.title',
  positions_differ: 'attention.item.recurringSendPositions.title',
  mail_differs: 'attention.item.recurringSendMail.title',
  company_differs: 'attention.item.recurringSendCompany.title',
  terms_differ: 'attention.item.recurringSendTerms.title',
  rhythm_differs: 'attention.item.recurringSendRhythm.title',
  one_off: 'attention.item.recurringSendOneOff.title',
  catch_up: 'attention.item.recurringSendCatchUp.title',
  run_by_hand: 'attention.item.recurringSendByHand.title',
  broke_off: 'attention.item.recurringSendBrokeOff.title',
  send_outcome_unknown: 'attention.item.recurringSendUnknown.title',
  send_running: 'attention.item.recurringSendUnknown.title',
};

/** US-A12.29: the invoices a Serie issued and did not mail, until a person sends or cancels them, and each Serie whose mails nobody answers for. */
function unsentItems(ctx: WorkspaceContext): AttentionItem[] {
  const invoices = unsentInvoices(ctx).map(
    (r): AttentionItem => ({
      queueId: QUEUE_ID,
      entityKind: SCHEDULE_ENTITY_KIND,
      entityId: `${r.scheduleId}:${r.documentId}:unsent`,
      titleKey: (WAITS_TITLE as Readonly<Record<string, string>>)[r.error] ?? 'attention.item.recurringUnsent.title',
      titleParams: { serie: r.serie, number: r.number ?? '', code: r.error },
      since: r.at,
      urgency: 'due',
      deepLink: { route: `/documents/${r.documentId}`, params: {} },
      reasonCode: r.error,
    }),
  );
  const serien = heldSerien(ctx).map(
    (s): AttentionItem => ({
      queueId: QUEUE_ID,
      entityKind: SCHEDULE_ENTITY_KIND,
      entityId: `${s.id}:nobody_allowed`,
      titleKey: 'attention.item.recurringSendNobody.title',
      titleParams: { serie: s.serie },
      since: s.since,
      urgency: 'due',
      deepLink: { route: '/recurring', params: { schedule: s.id } },
      reasonCode: 'send_nobody_allowed',
    }),
  );
  return [...invoices, ...serien];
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

/** US-A12.31: a Serie about to bill a year or longer, within `recurring.renewal_notice_days`. A reminder only: it leaves with the run. */
function renewalItems(ctx: WorkspaceContext): AttentionItem[] {
  return renewalsSoon(ctx, workDayOf(ctx, ctx.clock.now())).map((r): AttentionItem => ({
    queueId: QUEUE_ID,
    entityKind: SCHEDULE_ENTITY_KIND,
    entityId: `${r.scheduleId}:${r.dueOn}:renewal`,
    titleKey: 'attention.item.recurringRenewalSoon.title',
    titleParams: { serie: r.name ?? r.scheduleId, date: r.dueOn },
    since: r.noticeFrom,
    urgency: 'open',
    deepLink: { route: '/recurring', params: { schedule: r.scheduleId } },
    reasonCode: 'renewal_soon',
  }));
}

/** The reminders of one kind by the day they name, the nearest first (the hub keeps this order). */
function byDay(items: readonly AttentionItem[]): AttentionItem[] {
  const day = (i: AttentionItem): string => String(i.titleParams.date);
  return [...items].sort((a, b) => (day(a) < day(b) ? -1 : day(a) > day(b) ? 1 : 0));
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
    const failed = failedItems(ctx).length + openOneOffItems(ctx).length + draftBehindItems(ctx).length + unsentItems(ctx).length;
    const serien = activeSerien(ctx);
    if (serien.length === 0) return failed;
    return failed + indexItems(serien).length + unpaidItems(ctx, serien).length + endingSoonItems(ctx).length + noticeItems(ctx).length + renewalItems(ctx).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    const failed = [...failedItems(ctx), ...openOneOffItems(ctx), ...draftBehindItems(ctx), ...unsentItems(ctx)];
    const serien = activeSerien(ctx);
    if (serien.length === 0) return failed.slice(0, opts.limit);
    return [...failed, ...indexItems(serien), ...unpaidItems(ctx, serien), ...byDay(endingSoonItems(ctx)), ...byDay(noticeItems(ctx)), ...renewalItems(ctx)].slice(0, opts.limit);
  },
};
