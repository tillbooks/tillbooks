/**
 * D03 US-D03.55 (row stock-days): send a customer only goods with enough days left.
 *
 *  - `customer_days_left_set` keeps, per customer and if wanted per item, how many days a lot must still be good for on the
 *    day it leaves; `customer_days_left_list` reads it.
 *  - `delivery_notes.days_left` says what a delivery does with a lot that has fewer: `off` (default) nothing, `warn` books and
 *    says so, `refuse` needs `allowShortDated` with a reason from a person who may lift a rule of the company.
 *
 * While it is on, such a lot is shown and named, but nothing takes it by itself (`deliveryTracking.ts`, `pickingList.ts`).
 * A lot without a last day has nothing to measure and is never judged. §H-TENANT on every query.
 */

import { lotDay } from '../inventory/lotDay.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { liftOnce } from './companyRuleOverride.js';
import { readContact, resolveMergeChain } from './contact.js';

/** `off` (default), `warn` or `refuse`. */
export const DAYS_LEFT_SETTING = 'delivery_notes.days_left';
/** Ten years. */
const MOST_DAYS = 3650;

/** Whole calendar days from one day to another. */
export const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** How many days an item must still be good for at a customer: its own row, else the customer's, else 0 (also while off). */
export function daysNeeded(ctx: WorkspaceContext, contactId: string | null): (itemId: string) => number {
  if (contactId === null || getSetting<string>(ctx, DAYS_LEFT_SETTING) === 'off') return () => 0;
  const rows = ctx.store.db
    .prepare('SELECT item_id AS itemId, MAX(days) AS days FROM customer_days_left WHERE workspace_id = ? AND contact_id = ? GROUP BY item_id')
    .all(ctx.workspaceId, contactId) as { itemId: string | null; days: number }[];
  const of = new Map(rows.map((r) => [r.itemId, r.days]));
  return (itemId) => of.get(itemId) ?? of.get(null) ?? 0;
}

/** Whether goods with this last day have fewer days left on a day than are needed. No last day: nothing to measure. */
export const tooShort = (expiry: string | null, day: string, needed: number): boolean => needed > 0 && expiry !== null && daysBetween(day, expiry) < needed;

export interface ShortDated {
  code: 'lot_short_dated';
  soLineId: string;
  itemId: string;
  lotId: string;
  lotNumber: string | null;
  expiry: string;
  daysLeft: number;
  daysNeeded: number;
}

/** The lots with fewer days left on a day than this customer needs. None while the setting is off. */
function shortDated(ctx: WorkspaceContext, contactId: string | null, day: string, lines: readonly { soLineId: string; itemId: string; lotId: string | null }[]): ShortDated[] {
  const needed = daysNeeded(ctx, contactId);
  const read = ctx.store.db.prepare('SELECT number, substr(expiry_date, 1, 10) AS expiry FROM lot WHERE workspace_id = ? AND id = ?');
  const short: ShortDated[] = [];
  for (const { soLineId, itemId, lotId } of lines) {
    const days = needed(itemId);
    if (lotId === null || days === 0) continue;
    const lot = read.get(ctx.workspaceId, lotId) as { number: string | null; expiry: string | null } | undefined;
    // A last day that is none is not counted in days: the issue itself names such a lot (`lot_day_unreadable`).
    if (lot === undefined || lot.expiry === null || lotDay(lot.expiry).unreadable || !tooShort(lot.expiry, day, days)) continue;
    short.push({ code: 'lot_short_dated', soLineId, itemId, lotId, lotNumber: lot.number, expiry: lot.expiry, daysLeft: daysBetween(day, lot.expiry), daysNeeded: days });
  }
  return short;
}

/** Before the goods leave: what nothing takes by itself and is taken all the same, because a person named the lot for the line. */
export function shortDatedSoon(ctx: WorkspaceContext, contactId: string | null, day: string, lines: Parameters<typeof shortDated>[3]): { warnings?: ShortDated[] } {
  const once = new Map(lines.map((l) => [JSON.stringify([l.soLineId, l.lotId]), l]));
  const warnings = shortDated(ctx, contactId, day, [...once.values()]);
  return warnings.length === 0 ? {} : { warnings };
}

/** The lots of a delivery judged on the day the goods leave: the warnings, the refusal, and the reason that let them through. */
export function judgeDaysLeft(
  ctx: WorkspaceContext,
  contactId: string | null,
  day: string,
  lines: readonly { soLineId: string; itemId: string; lotId: string | null }[],
  ask: { allowShortDated?: unknown; overrideReason?: unknown },
): { refusal: Result } | { warnings: ShortDated[]; reason: string | null } {
  if (ask.allowShortDated !== undefined && typeof ask.allowShortDated !== 'boolean') return { refusal: err('invalid_input', { field: 'allowShortDated' }) };
  const short = shortDated(ctx, contactId, day, lines);
  const first = short[0];
  if (first === undefined || getSetting<string>(ctx, DAYS_LEFT_SETTING) !== 'refuse') return { warnings: short, reason: null };
  const { code, ...facts } = first;
  const lifted = liftOnce(ctx, { field: 'allowShortDated', asked: ask.allowShortDated, reason: ask.overrideReason }, err(code, { ...facts, lots: short, setting: DAYS_LEFT_SETTING, overrideWith: 'allowShortDated' }));
  return 'refusal' in lifted ? lifted : { warnings: short, reason: lifted.reason };
}

interface DaysRow {
  contactId: string;
  contactName: string;
  itemId: string | null;
  itemName: string | null;
  days: number;
}

const settingOff = (ctx: WorkspaceContext): Result | null => (getSetting<string>(ctx, DAYS_LEFT_SETTING) === 'off' ? err('setting_off', { setting: DAYS_LEFT_SETTING }) : null);

export function customerDaysLeftSet(ctx: WorkspaceContext, input: { contactId?: unknown; itemId?: unknown; days?: unknown; idempotencyKey?: unknown }): Result {
  const off = settingOff(ctx);
  if (off !== null) return off;
  const key = input.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  // Judged and written in one transaction. The memo is of the write alone: a refusal is judged again on every call.
  return ctx.store.tx(() => {
    const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'customer_days_left_set');
    if (replay !== undefined) return replay;
    const named = typeof input.contactId === 'string' ? readContact(ctx, input.contactId) : undefined;
    if (named === undefined) return err('not_found', { contactId: input.contactId ?? null });
    const contact = resolveMergeChain(ctx, named);
    const itemId = (input.itemId as string | null | undefined) ?? null;
    if (itemId !== null) {
      const item = typeof itemId !== 'string' ? undefined : (ctx.store.db.prepare('SELECT tracking_mode AS mode FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId) as { mode: string | null } | undefined);
      if (item === undefined) return err('not_found', { itemId });
      // Only a lot has a last day.
      if (item.mode !== 'lot' && item.mode !== 'both') return err('item_not_tracked', { itemId, trackingMode: item.mode ?? 'none', needs: 'lot' });
    }
    const days = input.days;
    // Left out is not «take it away»: that is said with null.
    if (days !== null && (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > MOST_DAYS)) return err('invalid_input', { field: 'days', min: 0, max: MOST_DAYS });
    const previous = (ctx.store.db.prepare('SELECT MAX(days) AS days FROM customer_days_left WHERE workspace_id = ? AND contact_id = ? AND item_id IS ?').get(ctx.workspaceId, contact.id, itemId) as { days: number | null }).days;
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'customer_days_left_set', (): Result => {
      const answer = { contactId: contact.id, itemId, days, previous };
      if (previous === days) return ok({ ...answer, changed: false });
      ctx.store.db.prepare('DELETE FROM customer_days_left WHERE workspace_id = ? AND contact_id = ? AND item_id IS ?').run(ctx.workspaceId, contact.id, itemId);
      const now = ctx.clock.now();
      if (days !== null) {
        ctx.store.db.prepare('INSERT INTO customer_days_left (id, workspace_id, contact_id, item_id, days, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)').run(ctx.ids.next('cdl'), ctx.workspaceId, contact.id, itemId, days, now, ctx.actor);
      }
      ctx.audit.record({ entityKind: 'customer_days_left', entityId: contact.id, action: 'update', actor: ctx.actor, at: now });
      return ok({ ...answer, changed: true });
    });
  });
}

export function customerDaysLeftList(ctx: WorkspaceContext, input: { contactId?: unknown } = {}): Result {
  const off = settingOff(ctx);
  if (off !== null) return off;
  const contactId = input.contactId ?? null;
  if (contactId !== null && (typeof contactId !== 'string' || ctx.store.db.prepare('SELECT 1 FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, contactId) === undefined)) return err('not_found', { contactId });
  const rows = ctx.store.db
    .prepare(
      `SELECT d.contact_id AS contactId, c.name AS contactName, d.item_id AS itemId, i.name AS itemName, MAX(d.days) AS days
         FROM customer_days_left d
         JOIN contact c ON c.workspace_id = d.workspace_id AND c.id = d.contact_id
         LEFT JOIN item i ON i.workspace_id = d.workspace_id AND i.id = d.item_id
        WHERE d.workspace_id = ? AND (? IS NULL OR d.contact_id = ?)
        GROUP BY d.contact_id, d.item_id
        ORDER BY c.name, d.contact_id, d.item_id IS NOT NULL, i.name, d.item_id`,
    )
    .all(ctx.workspaceId, contactId, contactId) as DaysRow[];
  return ok({ setting: getSetting<string>(ctx, DAYS_LEFT_SETTING), daysLeft: rows });
}
