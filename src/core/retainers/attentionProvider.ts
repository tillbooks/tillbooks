/**
 * D234 W1, THE MANDAT PENDENZEN (B04 US-B04.14 and US-B04.23). One queue, two kinds of item:
 *  - a Mandat period whose drafting FAILED (the run log, `retainer_run`), until it drafts (a later run or a
 *    period billed by hand settles its row): a missing VAT code never hides a fee;
 *  - a running period that used `retainers.alert_percent` (default 80, 0 = off) of its included time or of its
 *    cap, read live from the burn-down read model (`burnDown`), so the operator hears of it before the Mandat
 *    runs hot. Once per period by construction: the item names the period and leaves when the period ends.
 *
 * A pure read, fenced by `workspace_id` (§H-TENANT); it posts nothing and drafts nothing. Registered in
 * `ATTENTION_PROVIDERS` as one line. The entity kind is a hoisted const (the audit-vocabulary scraper must not
 * read a provider as an audit emitter).
 */

import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { getSetting } from '../settings/settings.js';
import { burnDown } from './draws.js';

const RETAINER_ENTITY_KIND = 'retainer';
const QUEUE_ID = 'retainer_attention';

interface MandatRow {
  id: string;
  name: string | null;
  contact_name: string | null;
}

function activeMandate(ctx: WorkspaceContext): MandatRow[] {
  return ctx.store.db
    .prepare(
      `SELECT r.id AS id, r.name AS name, c.name AS contact_name FROM retainer r
         LEFT JOIN contact c ON c.id = r.contact_id AND c.workspace_id = r.workspace_id
        WHERE r.workspace_id = ? AND r.status = 'active' ORDER BY r.created_at, r.id`,
    )
    .all(ctx.workspaceId) as MandatRow[];
}

function label(m: MandatRow): string {
  return m.name ?? m.contact_name ?? m.id;
}

/** US-B04.14: the failed periods not solved yet, oldest first. */
function failedItems(ctx: WorkspaceContext, mandate: readonly MandatRow[]): AttentionItem[] {
  const byId = new Map(mandate.map((m) => [m.id, m]));
  const rows = ctx.store.db
    .prepare("SELECT retainer_id, period_key, error_code, updated_at FROM retainer_run WHERE workspace_id = ? AND outcome = 'failed' ORDER BY period_key, retainer_id")
    .all(ctx.workspaceId) as { retainer_id: string; period_key: string; error_code: string | null; updated_at: string }[];
  return rows
    .filter((r) => byId.has(r.retainer_id))
    .map((r): AttentionItem => ({
      queueId: QUEUE_ID,
      entityKind: RETAINER_ENTITY_KIND,
      entityId: `${r.retainer_id}:${r.period_key}:run`,
      titleKey: 'attention.item.retainerRunFailed.title',
      titleParams: { mandat: label(byId.get(r.retainer_id) as MandatRow), period: r.period_key },
      since: r.updated_at,
      urgency: 'due',
      deepLink: { route: '/recurring', params: { tab: 'mandate', retainer: r.retainer_id } },
      reasonCode: r.error_code ?? 'unknown',
    }));
}

/** US-B04.23: the running periods at or over `retainers.alert_percent` of their hours or their cap. */
function thresholdItems(ctx: WorkspaceContext, mandate: readonly MandatRow[]): AttentionItem[] {
  const percent = getSetting<number>(ctx, 'retainers.alert_percent');
  if (!(percent > 0)) return [];
  const items: AttentionItem[] = [];
  for (const m of mandate) {
    const res = burnDown(ctx, { retainerId: m.id });
    if (!res.ok) continue;
    const b = res as unknown as { periodKey: string; coverageMinutes: number; consumedMinutes: number; coverageValueRappen: number; capRappen: number | null };
    const byHours = b.coverageMinutes > 0 && b.consumedMinutes * 100 >= b.coverageMinutes * percent;
    const byCap = b.capRappen !== null && b.capRappen > 0 && b.coverageValueRappen * 100 >= b.capRappen * percent;
    if (!byHours && !byCap) continue;
    const used = byHours ? Math.floor((b.consumedMinutes * 100) / b.coverageMinutes) : Math.floor((b.coverageValueRappen * 100) / (b.capRappen as number));
    items.push({
      queueId: QUEUE_ID,
      entityKind: RETAINER_ENTITY_KIND,
      entityId: `${m.id}:${b.periodKey}:threshold`,
      titleKey: 'attention.item.retainerThreshold.title',
      titleParams: { mandat: label(m), period: b.periodKey, percent: used },
      since: ctx.clock.now(),
      urgency: 'open',
      deepLink: { route: '/recurring', params: { tab: 'mandate', retainer: m.id } },
      reasonCode: byHours ? 'hours' : 'cap',
    });
  }
  return items;
}

export const retainerAttentionProvider: QueueProvider = {
  queueId: QUEUE_ID,
  labelKey: 'attention.queue.retainerAttention',
  area: 'sales',
  kind: 'do',
  readCapability: 'billing.read',
  rank: 26,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/recurring',
  count(ctx: WorkspaceContext): number {
    const mandate = activeMandate(ctx);
    if (mandate.length === 0) return 0;
    return failedItems(ctx, mandate).length + thresholdItems(ctx, mandate).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    const mandate = activeMandate(ctx);
    if (mandate.length === 0) return [];
    return [...failedItems(ctx, mandate), ...thresholdItems(ctx, mandate)].slice(0, opts.limit);
  },
};
