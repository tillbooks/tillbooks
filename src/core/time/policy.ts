/**
 * D239 (area 09, B01): the time-tracking POLICY, one module for every rule a workspace setting carries (D172).
 *
 * Each reader below names its setting and its default; nothing here writes. The one export another capability
 * depends on is `billedMinutesOf`: B02 (time billing) reads it so the preview, the time sheet and the invoice
 * line agree to the Rappen (`entryValueMinor(billedMinutesOf(ctx, row), rate_minor)`, once per entry, e24).
 *
 * NO POSTING PATH (P3): time stays pre-financial; `test/time/no-money-path.test.mjs` greps this directory.
 */

import type { WorkspaceContext } from '../context.js';
import { memberFor, samePerson } from '../access/capability.js';
import { getSetting } from '../settings/settings.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { dayStartUtc, nextCalendarDay, nextMonthStart, workDayOf } from './day.js';

// ---------------------------------------------------------------------------------------------------------
// Billed minutes: the billable split (pj-te-billable-split), then the rounding (pj-te-rounding), per entry.
// ---------------------------------------------------------------------------------------------------------

export type RoundingStep = 'none' | '6' | '15' | '30';
export type RoundingMode = 'up' | 'commercial';

/** Round minutes to a step. `up` is the ceiling; `commercial` rounds half up. `none` passes through. */
export function roundMinutes(minutes: number, step: RoundingStep, mode: RoundingMode): number {
  if (step === 'none' || minutes <= 0) return minutes;
  const s = Number(step);
  if (mode === 'up') return Math.ceil(minutes / s) * s;
  return Math.floor((minutes + s / 2) / s) * s;
}

/**
 * The minutes an entry BILLS: its `billable_minutes` when set (NULL = the same as `minutes`), then rounded per
 * entry by `time.rounding_step` / `time.rounding_mode` (defaults `none` / `up`, e11, e24). A running timer
 * (minutes NULL) bills 0. The real `minutes` are never changed: they stay the ArG working-time record.
 */
export function billedMinutesOf(
  ctx: WorkspaceContext,
  row: { minutes: number | null; billable_minutes?: number | null },
): number {
  if (row.minutes === null) return 0;
  const base = row.billable_minutes ?? row.minutes;
  const step = getSetting<string>(ctx, 'time.rounding_step') as RoundingStep;
  const mode = getSetting<string>(ctx, 'time.rounding_mode') as RoundingMode;
  return roundMinutes(base, step, mode);
}

// Duration input (pj-te-duration): the pure parser lives in `duration.ts` so the Studio imports the same rule.
export { parseDuration } from './duration.js';

// ---------------------------------------------------------------------------------------------------------
// Periods: a month `YYYY-MM` or an ISO week `YYYY-Www` (pj-appr-week), cut in the book's zone (pj-te-timezone).
// ---------------------------------------------------------------------------------------------------------

export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export const WEEK_RE = /^(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])$/;

/** The Monday (`YYYY-MM-DD`) of an ISO week. */
export function isoWeekMonday(year: number, week: number): string {
  const jan4 = new Date(Date.UTC(year, 0, 4, 12));
  const dow = jan4.getUTCDay() === 0 ? 7 : jan4.getUTCDay();
  const monday = new Date(jan4.getTime() - (dow - 1) * 86400000 + (week - 1) * 7 * 86400000);
  return monday.toISOString().slice(0, 10);
}

/** The ISO week (`YYYY-Www`) of a calendar day. */
export function isoWeekOf(day: string): string {
  const d = new Date(`${day}T12:00:00.000Z`);
  const dow = d.getUTCDay() === 0 ? 7 : d.getUTCDay();
  const thursday = new Date(d.getTime() + (4 - dow) * 86400000);
  const year = thursday.getUTCFullYear();
  const week = Math.floor((thursday.getTime() - Date.UTC(year, 0, 1, 12)) / (7 * 86400000)) + 1;
  return `${year}-W${String(week).padStart(2, '0')}`;
}

/** The local days `[fromDay, toDay)` a period covers, or null for a malformed period. */
export function periodDays(period: string): { fromDay: string; toDay: string } | null {
  if (MONTH_RE.test(period)) return { fromDay: `${period}-01`, toDay: nextMonthStart(period) };
  const w = WEEK_RE.exec(period);
  if (w) {
    const fromDay = isoWeekMonday(Number(w[1]), Number(w[2]));
    let toDay = fromDay;
    for (let i = 0; i < 7; i += 1) toDay = nextCalendarDay(toDay);
    return { fromDay, toDay };
  }
  return null;
}

/**
 * The SQL predicate "started_at falls on a local day in `[fromDay, toDay)`". A bare-day `started_at` compares as
 * a day; an instant compares against the UTC bounds of the local days (`day.ts`), so no stored column moves.
 */
export function startedInDays(ctx: WorkspaceContext, fromDay: string, toDay: string): { sql: string; params: string[] } {
  return {
    sql: '((length(started_at) = 10 AND started_at >= ? AND started_at < ?) OR (length(started_at) > 10 AND started_at >= ? AND started_at < ?))',
    params: [fromDay, toDay, dayStartUtc(ctx, fromDay), dayStartUtc(ctx, toDay)],
  };
}

/** A caller's `from`/`to` (a day or an instant): a day is a local day, an instant is compared as given. */
export function listBound(ctx: WorkspaceContext, value: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? dayStartUtc(ctx, value) : value;
}

// ---------------------------------------------------------------------------------------------------------
// Who the caller is (pj-appr-own, pj-te-others, pj-te-timer-other, pj-appr-four-eyes).
// ---------------------------------------------------------------------------------------------------------

/**
 * The user ids the calling seat logs time under: its member's `user_id` and its actor string (the Studio
 * logs under `whoami.userId ?? whoami.actor`). Null when the caller is not a seated member: an unprovisioned
 * book is one person's, so there is no one else's time to protect (the local owner, the test harness).
 */
export function callerUserIds(ctx: WorkspaceContext): readonly string[] | null {
  const member = memberFor(ctx.store, ctx.workspaceId, ctx.actor);
  if (member === undefined) return null;
  return [member.userId, ctx.actor];
}

/** Whether `userId` is the caller's own. A non-member caller owns every entry (see above). */
export function isOwnUser(ctx: WorkspaceContext, userId: string): boolean {
  const own = callerUserIds(ctx);
  return own === null || own.includes(userId);
}

/**
 * Whether the caller is the person of the entry (four eyes): its member user, its actor, or the same
 * person under another actor string (a personal API token is its minter, D264: `samePerson`).
 */
export function isSelf(ctx: WorkspaceContext, userId: string): boolean {
  const member = memberFor(ctx.store, ctx.workspaceId, ctx.actor);
  return (
    userId === ctx.actor ||
    (member !== undefined && member.userId === userId) ||
    samePerson(ctx.store, ctx.workspaceId, userId, ctx.actor)
  );
}

/** Another person's entry needs `time.edit_others` (e20); one's own never does. */
export function assertMayTouch(ctx: WorkspaceContext, userId: string, entryId?: string): Result | null {
  if (isOwnUser(ctx, userId)) return null;
  const capable = ctx.capabilities.assert('time.edit_others');
  if (capable.ok) return null;
  return err('not_your_entry', { ...(entryId === undefined ? {} : { entryId }), userId, capability: 'time.edit_others' });
}

// ---------------------------------------------------------------------------------------------------------
// Capture guards: a locked month or lock date (pj-appr-lock-new, pj-appr-lockdate), a closed project
// (pj-use-closed), the day cap and overlaps (pj-te-policy), the required parts (pj-task-required).
// ---------------------------------------------------------------------------------------------------------

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Whether the work day `day` is closed for new time on `projectId`: a period lock covers it (a `time_lock`
 * of the whole book or of this project), a locked entry of this project sits in its month (books locked
 * before the lock table existed), or it is before `time.lock_before`.
 */
export function lockedReason(ctx: WorkspaceContext, day: string, projectId: string): { why: string; period?: string } | null {
  const lockBefore = getSetting<string>(ctx, 'time.lock_before');
  if (/^\d{4}-\d{2}-\d{2}$/.test(lockBefore) && day < lockBefore) return { why: 'lock_date', period: lockBefore };
  const month = day.slice(0, 7);
  const locks = ctx.store.db
    .prepare('SELECT period, project_id FROM time_period_lock WHERE workspace_id = ? AND (project_id IS NULL OR project_id = ?)')
    .all(ctx.workspaceId, projectId) as { period: string; project_id: string | null }[];
  for (const l of locks) {
    const days = periodDays(l.period);
    if (days !== null && day >= days.fromDay && day < days.toDay) return { why: 'period_locked', period: l.period };
  }
  // A book locked before the lock table existed (no lock row at all): a locked entry of this project in the
  // month stands for the month's lock.
  if (locks.length > 0 || hasAnyLock(ctx)) return null;
  const span = startedInDays(ctx, `${month}-01`, nextMonthStart(month));
  const legacy = ctx.store.db
    .prepare(`SELECT id FROM time_entry WHERE workspace_id = ? AND project_id = ? AND status = 'locked' AND ${span.sql} LIMIT 1`)
    .get(ctx.workspaceId, projectId, ...span.params) as { id: string } | undefined;
  if (legacy !== undefined) return { why: 'period_locked', period: month };
  return null;
}

function hasAnyLock(ctx: WorkspaceContext): boolean {
  return ctx.store.db.prepare('SELECT 1 FROM time_period_lock WHERE workspace_id = ? LIMIT 1').get(ctx.workspaceId) !== undefined;
}

/** The lock guard: refuses `period_locked` unless the setting allows or the call gives an audited reason. */
export function guardLocked(ctx: WorkspaceContext, day: string, projectId: string, overrideReason: unknown): Result | null {
  const locked = lockedReason(ctx, day, projectId);
  if (locked === null) return null;
  if (getSetting<string>(ctx, 'time.locked_month_new') === 'allow') return null;
  if (nonEmpty(overrideReason)) return null;
  return err('period_locked', { day, ...locked, needs: 'overrideReason' });
}

/** The project-status guard (e12): `on_hold`/`closed` asks for a reason by default; `draft` and `active` pass. */
export function guardProjectOpen(
  ctx: WorkspaceContext,
  project: { id: string; status: string },
  overrideReason: unknown,
): Result | null {
  if (project.status !== 'on_hold' && project.status !== 'closed') return null;
  const rule = getSetting<string>(ctx, 'time.closed_project');
  if (rule === 'allow') return null;
  if (rule === 'ask_reason' && nonEmpty(overrideReason)) return null;
  return err('project_not_open', {
    projectId: project.id,
    status: project.status,
    ...(rule === 'ask_reason' ? { needs: 'overrideReason' } : {}),
  });
}

/** What `time.entry_requires` demands (default `none`). */
export function guardRequired(ctx: WorkspaceContext, entry: { itemId: string | null; notes: string | null }): Result | null {
  const rule = getSetting<string>(ctx, 'time.entry_requires');
  if ((rule === 'activity' || rule === 'both') && entry.itemId === null) return err('activity_required', { setting: 'time.entry_requires' });
  if ((rule === 'note' || rule === 'both') && !nonEmpty(entry.notes)) return err('note_required', { setting: 'time.entry_requires' });
  return null;
}

/**
 * The instant an entry's synthetic `ended_at` is counted from: the instant itself, or for a bare day its UTC
 * midnight (the pre-D239 rule, kept so a day-only entry's stored `ended_at` does not move).
 */
export function startMs(_ctx: WorkspaceContext, startedAt: string): number {
  return Date.parse(startedAt.length === 10 ? `${startedAt}T00:00:00Z` : startedAt);
}

/** The day cap (off by default) and an overlap that is refused (pj-te-policy; the default only says it, `overlapWarning`). `excludeId` is the entry being edited. */
export function guardPolicy(
  ctx: WorkspaceContext,
  entry: PolicyEntry,
): Result | null {
  const cap = getSetting<number>(ctx, 'time.max_minutes_per_day');
  if (cap > 0) {
    const refused = dayCap(ctx, entry, cap);
    if (refused !== null) return refused;
  }
  if (getSetting<string>(ctx, 'time.overlap') !== 'refuse') return null;
  const other = overlapping(ctx, entry);
  return other === null ? null : err('entries_overlap', { entryId: other, setting: 'time.overlap' });
}

type PolicyEntry = { userId: string; startedAt: string; minutes: number; excludeId?: string };

/** The person's other entries of the work day `entry` starts on. */
function sameDay(ctx: WorkspaceContext, entry: PolicyEntry): { day: string; rows: { id: string; started_at: string; minutes: number }[] } {
  const day = workDayOf(ctx, entry.startedAt);
  const span = startedInDays(ctx, day, nextCalendarDay(day));
  const rows = ctx.store.db
    .prepare(`SELECT id, started_at, minutes FROM time_entry WHERE workspace_id = ? AND user_id = ? AND minutes IS NOT NULL AND id != ? AND ${span.sql}`)
    .all(ctx.workspaceId, entry.userId, entry.excludeId ?? '', ...span.params) as { id: string; started_at: string; minutes: number }[];
  return { day, rows };
}

function dayCap(ctx: WorkspaceContext, entry: PolicyEntry, cap: number): Result | null {
  const { day, rows } = sameDay(ctx, entry);
  const total = rows.reduce((sum, r) => sum + r.minutes, 0) + entry.minutes;
  return total > cap ? err('day_limit_exceeded', { day, minutes: total, limit: cap, setting: 'time.max_minutes_per_day' }) : null;
}

type Span = { id: string; started_at: string; minutes: number; billable_minutes: number | null };

/**
 * The person's finished entries with a clock time that stand between two instants, whatever day they start on. The query
 * only narrows (its day arithmetic is not exact, so it takes a minute more on both sides); the caller compares to the millisecond.
 */
function standingIn(ctx: WorkspaceContext, userId: string, from: number, to: number, billedOnly = false): (Span & { from: number; to: number })[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, started_at, minutes, billable_minutes FROM time_entry
        WHERE workspace_id = ? AND user_id = ? AND minutes IS NOT NULL AND length(started_at) > 10${billedOnly ? " AND status = 'billed'" : ''}
          AND julianday(started_at) < julianday(?) AND julianday(started_at) + minutes / 1440.0 > julianday(?)
        ORDER BY started_at, id`,
    )
    .all(ctx.workspaceId, userId, new Date(to + 60000).toISOString(), new Date(from - 60000).toISOString()) as Span[];
  return rows
    .map((r) => ({ ...r, from: Date.parse(r.started_at), to: Date.parse(r.started_at) + r.minutes * 60000 }))
    .filter((r) => r.from < to && from < r.to);
}

/** The first other entry of the person that stands at the same time, or null. An entry with a day and no clock time overlaps nothing. */
function overlapping(ctx: WorkspaceContext, entry: PolicyEntry): string | null {
  if (entry.startedAt.length === 10) return null;
  const from = Date.parse(entry.startedAt);
  return standingIn(ctx, entry.userId, from, from + entry.minutes * 60000).find((r) => r.id !== entry.excludeId)?.id ?? null;
}

/** The hint beside a written entry (`time.overlap` = `warn`): the other entry it overlaps. Read before the write. */
export function overlapWarning(ctx: WorkspaceContext, entry: PolicyEntry): { warnings?: { code: 'entries_overlap'; entryId: string }[] } {
  if (getSetting<string>(ctx, 'time.overlap') !== 'warn') return {};
  const other = overlapping(ctx, entry);
  return other === null ? {} : { warnings: [{ code: 'entries_overlap', entryId: other }] };
}

export interface OverlapPair {
  /** The earlier entry first. */
  entryIds: [string, string];
  userId: string;
  /** The minutes that stand in both, at most what the shorter of them bills. */
  minutes: number;
  /** When the common time begins. */
  from: string;
  /** The entry of the pair that an invoice already carries. */
  billedEntryId?: string;
}

/**
 * Every pair of one person's entries that stand at the same time (`time.overlap` = `warn`): among the given ones, and of
 * a given one with an entry that is billed already. An entry that bills nothing makes no pair.
 */
export function overlapPairs(ctx: WorkspaceContext, entries: readonly { id: string; user_id: string; started_at: string; minutes: number | null; billable_minutes?: number | null }[]): OverlapPair[] {
  if (getSetting<string>(ctx, 'time.overlap') !== 'warn') return [];
  type Item = { id: string; from: number; to: number; bills: number; billed: boolean };
  const given = new Set(entries.map((e) => e.id));
  const byPerson = new Map<string, Item[]>();
  for (const e of entries) {
    const bills = e.billable_minutes ?? e.minutes ?? 0;
    if (e.minutes === null || e.started_at.length === 10 || bills <= 0) continue;
    const from = Date.parse(e.started_at);
    const list = byPerson.get(e.user_id) ?? [];
    list.push({ id: e.id, from, to: from + e.minutes * 60000, bills, billed: false });
    byPerson.set(e.user_id, list);
  }
  const pairs: OverlapPair[] = [];
  for (const [userId, list] of byPerson) {
    const first = list.reduce((n, x) => Math.min(n, x.from), Infinity);
    const last = list.reduce((n, x) => Math.max(n, x.to), -Infinity);
    for (const r of standingIn(ctx, userId, first, last, true)) {
      const bills = r.billable_minutes ?? r.minutes;
      if (!given.has(r.id) && bills > 0) list.push({ id: r.id, from: r.from, to: r.to, bills, billed: true });
    }
    list.sort((a, b) => a.from - b.from || a.to - b.to || (a.id < b.id ? -1 : 1));
    list.forEach((a, i) => {
      for (const b of list.slice(i + 1)) {
        if (b.from >= a.to) break;
        if (a.billed && b.billed) continue;
        const minutes = Math.min(Math.round((Math.min(a.to, b.to) - b.from) / 60000), a.bills, b.bills);
        const billedEntryId = a.billed ? a.id : b.billed ? b.id : null;
        if (minutes > 0) pairs.push({ entryIds: [a.id, b.id], userId, minutes, from: new Date(b.from).toISOString(), ...(billedEntryId === null ? {} : { billedEntryId }) });
      }
    });
  }
  return pairs;
}

/** The activity (pj-task-activity, e1): an active D00 service item of this tenant. */
export function guardItem(ctx: WorkspaceContext, itemId: string): Result | null {
  const item = ctx.store.db
    .prepare('SELECT id, kind, status FROM item WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, itemId) as { id: string; kind: string | null; status: string } | undefined;
  if (item === undefined) return err('item_not_found', { itemId });
  if (item.kind === 'product') return err('item_not_service', { itemId });
  if (item.status !== 'active') return err('item_not_active', { itemId, status: item.status });
  return null;
}

/** The contact person (pj-task-contact-person): a contact of this tenant. */
export function guardContact(ctx: WorkspaceContext, contactId: string): Result | null {
  const row = ctx.store.db
    .prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, contactId) as { id: string } | undefined;
  return row === undefined ? err('contact_not_found', { contactId }) : null;
}

/** Under `time.approval = off` (e9) logged time is approved, and approved-but-unbilled time stays editable. */
export function approvalOff(ctx: WorkspaceContext): boolean {
  return getSetting<string>(ctx, 'time.approval') === 'off';
}

/** Whether the caller sees rates and amounts (`time.rates_visible`, default `all`). */
export function mayseeRates(ctx: WorkspaceContext): boolean {
  if (getSetting<string>(ctx, 'time.rates_visible') === 'all') return true;
  return ctx.capabilities.assert('manage_master_data').ok || ctx.capabilities.assert('time.approve').ok;
}
