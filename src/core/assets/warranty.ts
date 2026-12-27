/**
 * D241 an-mnt-warranty (US-H08.7) and an-api-events (US-H09.14): the reminder before an asset's
 * warranty ends.
 *
 * ONE PREDICATE, THREE READERS. `warrantyDueRows` is the whole rule: an asset that is in the books
 * (active or fully depreciated; a draft is not bought yet, a disposed or archived asset is gone) whose
 * `warranty_until` lies between today and today plus `assets.warranty_reminder_days`. The G01 tick
 * source below fires `asset.warranty_due` from it, the G15 provider shows it in Pendenzen, and the read
 * verb `asset_warranty_due_list` answers it over MCP, so "in the inbox" and "fires the rule" cannot
 * drift apart (the `task.due` shape, `src/core/tasks/tickSource.ts`).
 *
 * THE SETTING DECIDES, AND 0 IS OFF (D172). `assets.warranty_reminder_days` defaults to 0, so a book
 * that never set it sees nothing, exactly as before this row.
 *
 * THE OCCURRENCE KEY is `asset.warranty_due:<assetId>:<warranty_until>`: one warranty end fires once
 * however many ticks see it, and a changed date is a new occurrence, which is what "changing the date
 * re-arms it" means.
 *
 * Read only, no money; every query is fenced by `ctx.workspaceId` (§H-TENANT). The automation imports
 * are TYPE-ONLY, so the runtime graph stays acyclic (`tick.ts` imports this file's value).
 */

import type { WorkspaceContext } from '../context.js';
import { ok } from '../result.js';
import type { Result } from '../result.js';
import type { TickSource } from '../automation/tick.js';
import type { AutomationEvent, RuleRow } from '../automation/fire.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { getSetting } from '../settings/settings.js';
import { bookToday } from '../time/day.js';

/** The workspace setting that holds the look-ahead (D172; 0, the default, turns the reminder off). */
export const WARRANTY_REMINDER_SETTING = 'assets.warranty_reminder_days';

/** Hoisted const, so the audit-vocabulary scraper does not read the provider as an audit emitter. */
const ASSET_ENTITY_KIND = 'asset';

export interface WarrantyDueRow {
  id: string;
  number: string;
  name: string;
  warranty_until: string;
  updated_at: string;
}

function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The look-ahead in days, 0 when the setting is off or unreadable. */
export function warrantyReminderDays(ctx: WorkspaceContext): number {
  const days = getSetting<number>(ctx, WARRANTY_REMINDER_SETTING);
  return typeof days === 'number' && Number.isInteger(days) && days > 0 ? days : 0;
}

/** The assets whose warranty ends within the look-ahead of `today` (YYYY-MM-DD), soonest first. */
export function warrantyDueRows(ctx: WorkspaceContext, today: string): WarrantyDueRow[] {
  const days = warrantyReminderDays(ctx);
  if (days === 0) return [];
  const horizon = addDays(today, days);
  return ctx.store.db
    .prepare(
      `SELECT id, number, name, warranty_until, updated_at FROM asset
        WHERE workspace_id = ? AND status IN ('active', 'fully_depreciated')
          AND warranty_until IS NOT NULL AND warranty_until <> ''
          AND substr(warranty_until, 1, 10) >= ? AND substr(warranty_until, 1, 10) <= ?
        ORDER BY warranty_until, number, id`,
    )
    .all(ctx.workspaceId, today, horizon) as WarrantyDueRow[];
}

function view(row: WarrantyDueRow) {
  return { assetId: row.id, number: row.number, name: row.name, warrantyUntil: row.warranty_until.slice(0, 10) };
}

/** `asset_warranty_due_list`: the same rows over MCP, with the window that produced them. */
export function assetWarrantyDueList(ctx: WorkspaceContext, input: { asOf?: string } = {}): Result {
  const today = typeof input.asOf === 'string' && /^\d{4}-\d{2}-\d{2}/.test(input.asOf) ? input.asOf.slice(0, 10) : bookToday(ctx);
  const days = warrantyReminderDays(ctx);
  const rows = warrantyDueRows(ctx, today);
  return ok({ asOf: today, reminderDays: days, assets: rows.map(view), total: rows.length });
}

/** G01: `asset.warranty_due`, fired from `run_due_automations` (`TICK_SOURCES`). */
export const warrantyDueTickSource: TickSource = {
  events: ['asset.warranty_due'],

  due(ctx: WorkspaceContext, _rule: RuleRow, _lastFiredAt: string | null, asOf: string): AutomationEvent[] {
    return warrantyDueRows(ctx, asOf.slice(0, 10)).map((row) => {
      const asset = view(row);
      return {
        event: 'asset.warranty_due',
        entityKind: ASSET_ENTITY_KIND,
        entityId: row.id,
        // A tick occurrence has no verb, so the asset rides `result` (what a template reads) and its own field.
        payload: { input: {}, result: { asset }, asset },
        eventRef: `asset.warranty_due:${row.id}:${asset.warrantyUntil}`,
        emittedBy: '',
      };
    });
  },
};

/** G15: the warranties that end soon, `due` in Pendenzen until the day. A link only: it settles nothing. */
export const assetWarrantyDueProvider: QueueProvider = {
  queueId: 'asset_warranty_due',
  labelKey: 'attention.queue.assetWarrantyDue',
  area: 'accounting',
  kind: 'note',
  readCapability: 'read_master_data',
  rank: 28,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/assets',
  count(ctx: WorkspaceContext): number {
    return warrantyDueRows(ctx, bookToday(ctx)).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    return warrantyDueRows(ctx, bookToday(ctx))
      .slice(0, opts.limit)
      .map(
        (row): AttentionItem => ({
          queueId: 'asset_warranty_due',
          entityKind: ASSET_ENTITY_KIND,
          entityId: `${row.id}:${row.warranty_until.slice(0, 10)}:warranty`,
          titleKey: 'attention.item.assetWarrantyDue.title',
          titleParams: { asset: `${row.number} ${row.name}`, date: row.warranty_until.slice(0, 10) },
          since: row.updated_at,
          dueAt: row.warranty_until.slice(0, 10),
          urgency: 'due',
          deepLink: { route: '/assets', params: { asset: row.id } },
          reasonCode: 'warranty_due',
        }),
      );
  },
};
