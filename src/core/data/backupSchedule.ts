/**
 * G04 item 18 (gap betrieb-1): A BACKUP BY ITSELF, AND A WORD WHEN IT IS MISSING.
 *
 * NOTHING IS REMEMBERED THAT CAN BE LOOKED UP. A day is done when a backup made for it is there (`backups.due_on`, written with
 * the backup's own row). What is missing is worked out from the plan and the backups, so no row can say otherwise and a book
 * nobody can write to is told as well. The design and what failed before it: docs/planning/lane-rulings/companies-backups-files.md.
 *
 * WHEN. `backup.schedule` is off (as before), daily or weekly, `backup.hour` the hour in the company's zone. The last due
 * day is asked, never only today: a computer that was off in the evening makes up for it when TILL runs again, once, and
 * a schedule just switched on makes its first backup at once. After a failure the next attempt waits an hour.
 *
 * WHO. There is no automation identity (G01's rule): it runs as the person who set the schedule, else as the owner seat,
 * never as an agent, each asked live for the right to make a backup. When neither may, that is a failure like any other.
 *
 * WHAT IS CLEARED. `backup.keep` counts only the backups this schedule made, and only the sound ones. Older ones go
 * through `delete_backup`, so the last way back is refused there and each deletion stands in the audit. What a person or an
 * agent made is never touched. The newest are those made last, not those with the latest date: a computer whose clock once
 * ran ahead leaves backups dated in the future, and they would push every later one out.
 *
 * THE WORD. A due day without a sound backup made since stands in the Pendenzen: at once when an attempt failed or nothing
 * runs by itself in this company (`automation.scheduler`), else after two hours. Any backup made since ends it, by whomever.
 * `backup.warn_days` adds a line when the newest sound backup is older than that, with or without a schedule, and
 * `backup.restore_drill` one when it is time to try a restore again (`backupTry.ts`).
 */
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { capabilityFor, isGovernedSeat } from '../access/capability.js';
import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { settingInForce } from '../settings/settings.js';
import { AUTOMATION_SCHEDULER_SETTING, schedulerRunsIn } from '../automation/schedulerSwitch.js';
import { hourOf, instantOfHour } from '../time/day.js';
import { restoreDrill } from './backupTry.js';
import { CLOCK_SLACK_MS, dayHasBackup, isSound, newestWayBack as newestOf, parseBackupRef, storedBackups, type StoredBackup } from './portability.js';

export const BACKUP_SCHEDULES = ['off', 'daily', 'weekly'] as const;
export const BACKUP_WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
type Schedule = (typeof BACKUP_SCHEDULES)[number];

/** The owner seat, asked when the person who set the schedule may not. */
export const BACKUP_SEAT = 'studio';
const RIGHT = 'manage_data_export';
/** Hoisted, so the audit-vocabulary scraper does not read the provider as an audit emitter. */
const BACKUP_ENTITY_KIND = 'backup';
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** How long a due day may wait for its backup before it is told. */
const LATE_HOURS = 2;
/** The mark of a backup made while the clock was wrong: the schedule's own, but for no day. */
const AHEAD = 'ahead';
/** «Not now»: nothing is wrong with the backup, and the next minute asks again. */
const NOT_NOW: ReadonlySet<string> = new Set(['day_already_backed_up', 'store_busy', 'book_held', 'schema_newer_than_runtime', 'workspace_archived']);

/** A registry write as `actor`, which is where the right, the audit and the memo are. `dueOn` reaches the engine beside the input. */
export type BackupWrite = (verb: 'create_backup' | 'delete_backup', actor: string, input: Record<string, unknown>, dueOn?: string) => Result;

interface Failure {
  due_on: string;
  error_code: string;
  attempts: number;
  first_at: string;
  last_at: string;
}

/** The value in force. A stored one that cannot be read throws: read as «off» it would end the backups without a word. */
function inForce<T extends string | number>(ctx: WorkspaceContext, key: string): T {
  const { value, stale } = settingInForce<T>(ctx, key);
  if (stale) throw new Error(`${key}: the stored value cannot be read`);
  return value;
}

const shift = (day: string, by: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + by * DAY_MS).toISOString().slice(0, 10);
/** 0 is Monday, the order of `BACKUP_WEEKDAYS`. */
const weekdayOf = (day: string): number => (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;

interface Plan {
  mode: Schedule;
  hour: number;
  weekday: (typeof BACKUP_WEEKDAYS)[number];
  /** The last day a backup was due on, and the next one. NULL while the schedule is off. */
  due: string | null;
  next: string | null;
  /** The instant the last due day's hour began. */
  dueAt: number;
}

function planOf(ctx: WorkspaceContext, at: string): Plan {
  const mode = inForce<Schedule>(ctx, 'backup.schedule');
  const hour = inForce<number>(ctx, 'backup.hour');
  const weekday = inForce<Plan['weekday']>(ctx, 'backup.weekday');
  if (mode === 'off') return { mode, hour, weekday, due: null, next: null, dueAt: 0 };
  const now = hourOf(ctx, at);
  const reached = now.hour >= hour ? now.day : shift(now.day, -1);
  if (mode === 'daily') return { mode, hour, weekday, due: reached, next: shift(reached, 1), dueAt: instantOfHour(ctx, reached, hour) };
  const due = shift(reached, -((weekdayOf(reached) - BACKUP_WEEKDAYS.indexOf(weekday) + 7) % 7));
  return { mode, hour, weekday, due, next: shift(due, 7), dueAt: instantOfHour(ctx, due, hour) };
}

const failureOf = (ctx: WorkspaceContext): Failure | undefined =>
  ctx.store.db.prepare('SELECT due_on, error_code, attempts, first_at, last_at FROM backup_schedule_failure WHERE workspace_id = ?').get(ctx.workspaceId) as Failure | undefined;

/** Who set the schedule, then the owner seat; no agent, and only who may make a backup now. */
function seats(ctx: WorkspaceContext): string[] {
  const setter = ctx.store.db.prepare("SELECT updated_by FROM workspace_setting WHERE workspace_id = ? AND key = 'backup.schedule'").get(ctx.workspaceId) as { updated_by: string | null } | undefined;
  const asked = [setter?.updated_by, BACKUP_SEAT].filter((a): a is string => typeof a === 'string' && a !== '');
  return [...new Set(asked)].filter((a) => !isGovernedSeat(ctx.store, a) && capabilityFor(ctx.store, ctx.workspaceId, a, RIGHT));
}

/** The backups this schedule made that are still in the history. */
export function scheduledBackupIds(ctx: WorkspaceContext): ReadonlySet<string> {
  const rows = ctx.store.db.prepare('SELECT id FROM backups WHERE workspace_id = ? AND due_on IS NOT NULL').all(ctx.workspaceId) as { id: string }[];
  return new Set(rows.map((r) => r.id));
}

export type BackupStepReport = { due: string; made: string; cleared: string[] } | { due: string; failed: string } | null;

/** One look of the scheduler at one company. Null: nothing is due, it was tried less than an hour ago, or not now. */
export function runBackupStep(ctx: WorkspaceContext, write: BackupWrite): BackupStepReport {
  const at = ctx.clock.now();
  const { due } = planOf(ctx, at);
  if (due === null) return null;
  giveDaysBack(ctx, at);
  if (dayHasBackup(ctx.store.db, ctx.workspaceId, due)) return null;
  const before = failureOf(ctx);
  // A clock set back never holds the next attempt up.
  const since = before?.due_on === due ? Date.parse(at) - Date.parse(before.last_at) : HOUR_MS;
  if (since >= 0 && since < HOUR_MS) return null;

  let made: Result | null = null;
  let seat = BACKUP_SEAT;
  for (seat of seats(ctx)) {
    made = write('create_backup', seat, { workspaceId: ctx.workspaceId, idempotencyKey: ctx.ids.next('bsk') }, due);
    // A book with wages asks for more than one right: the next seat may hold them.
    if (made.ok || made.error !== 'permission_denied') break;
  }
  if (made?.ok === true) return { due, made: String(made.backupId), cleared: clearOld(ctx, write, seat) };
  const error = made === null ? 'no_seat_may_back_up' : made.error;
  if (NOT_NOW.has(error)) return null;
  ctx.store.tx(() =>
    ctx.store.db
      .prepare(
        `INSERT INTO backup_schedule_failure (workspace_id, due_on, error_code, attempts, first_at, last_at) VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT (workspace_id) DO UPDATE SET error_code = excluded.error_code, last_at = excluded.last_at,
           attempts = CASE WHEN due_on = excluded.due_on THEN attempts + 1 ELSE 1 END,
           first_at = CASE WHEN due_on = excluded.due_on THEN first_at ELSE excluded.first_at END, due_on = excluded.due_on`,
      )
      .run(ctx.workspaceId, due, error, at, at),
  );
  return { due, failed: error };
}

/** A scheduled backup dated more than a day ahead was made by a wrong clock: its day still comes. */
function giveDaysBack(ctx: WorkspaceContext, at: string): void {
  const latest = new Date(Date.parse(at) + CLOCK_SLACK_MS).toISOString();
  const wrong = ctx.store.db.prepare('SELECT 1 FROM backups WHERE workspace_id = ? AND due_on IS NOT NULL AND due_on <> ? AND created_at > ?').get(ctx.workspaceId, AHEAD, latest);
  if (wrong === undefined) return;
  ctx.store.tx(() => ctx.store.db.prepare('UPDATE backups SET due_on = ? WHERE workspace_id = ? AND due_on IS NOT NULL AND created_at > ?').run(AHEAD, ctx.workspaceId, latest));
}

/**
 * What `backup.keep` no longer wants. The backup an open move holds as its way back (`migration_plan.backup_ref`) stays, for
 * a later one already holds moved records. A deletion that is refused (the last way back, a file in use) waits for the next time.
 */
function clearOld(ctx: WorkspaceContext, write: BackupWrite, seat: string): string[] {
  const keep = inForce<number>(ctx, 'backup.keep');
  if (keep === 0) return [];
  const made = ctx.store.db.prepare('SELECT id FROM backups WHERE workspace_id = ? ORDER BY rowid DESC').all(ctx.workspaceId) as { id: string }[];
  const place = new Map(made.map((r, i) => [r.id, i]));
  const old = storedBackups(ctx.store.db, ctx.workspaceId)
    .filter((b) => b.due_on !== null && isSound(b))
    .sort((a, b) => (place.get(a.id) ?? 0) - (place.get(b.id) ?? 0))
    .slice(keep);
  const held = new Set(
    (ctx.store.db.prepare("SELECT backup_ref AS ref FROM migration_plan WHERE workspace_id = ? AND status IN ('planned','trial','live')").all(ctx.workspaceId) as { ref: string | null }[])
      .map((p) => parseBackupRef(p.ref)?.backupId),
  );
  return old.filter((b) => !held.has(b.id) && write('delete_backup', seat, { workspaceId: ctx.workspaceId, backupId: b.id, idempotencyKey: ctx.ids.next('bsk') }).ok).map((b) => b.id);
}

export interface BackupScheduleState {
  mode: Schedule;
  hour: number;
  weekday: string;
  keep: number;
  warnDays: number;
  /** The day the next one is due on, in the company's zone; null while the schedule is off or nothing runs by itself here. */
  nextOn: string | null;
  /** The last due day and what became of it: `at` and `backupId` of its backup, or the reason it has none. Null while the schedule is off. */
  last: { dueOn: string; at: string | null; backupId: string | null; error: string | null; attempts: number } | null;
}

/** What `list_backups` says of the schedule. */
export function backupScheduleState(ctx: WorkspaceContext): BackupScheduleState {
  const plan = planOf(ctx, ctx.clock.now());
  const stored = storedBackups(ctx.store.db, ctx.workspaceId);
  const row = plan.due === null ? undefined : stored.find((b) => b.due_on === plan.due);
  // The hour was moved later after today's backup: today is done, the next one comes a day (or a week) after.
  const nextDone = plan.next !== null && stored.some((b) => b.due_on === plan.next);
  const next = plan.next !== null && nextDone ? shift(plan.next, plan.mode === 'weekly' ? 7 : 1) : plan.next;
  const failure = failureOf(ctx);
  const failed = row === undefined && failure?.due_on === plan.due ? failure : undefined;
  return {
    mode: plan.mode,
    hour: plan.hour,
    weekday: plan.weekday,
    keep: inForce<number>(ctx, 'backup.keep'),
    warnDays: inForce<number>(ctx, 'backup.warn_days'),
    nextOn: schedulerRunsIn(ctx) ? next : null,
    last: plan.due === null ? null : { dueOn: plan.due, at: row?.created_at ?? failed?.last_at ?? null, backupId: row?.id ?? null, error: failed?.error_code ?? null, attempts: failed?.attempts ?? 0 },
  };
}

/** The newest sound backup of this company whose date can be believed. */
export function newestWayBack(ctx: WorkspaceContext): StoredBackup | undefined {
  return newestOf(storedBackups(ctx.store.db, ctx.workspaceId), ctx.clock.now());
}

export interface BackupTrouble {
  /**
   * The last due day has no sound backup made since: `stopped` when nothing runs by itself in this company, `failed` with the
   * reason of the last attempt, `missing` when nobody knows why. `late`: the newest one is older than `backup.warn_days`.
   */
  what: 'stopped' | 'failed' | 'missing' | 'late';
  since: string;
  dueOn?: string;
  error?: string;
  /** Full days since the newest sound backup; null when there is none. */
  days: number | null;
}

/** What is wrong with the backups of this company, or null. THE ONE answer the Pendenzen and the status answer share. */
export function backupTrouble(ctx: WorkspaceContext): BackupTrouble | null {
  const at = ctx.clock.now();
  const newest = newestWayBack(ctx);
  const days = newest === undefined ? null : Math.max(0, Math.floor((Date.parse(at) - Date.parse(newest.created_at)) / DAY_MS));
  const missing = missingSince(ctx, at, newest);
  if (missing !== null) return { ...missing, days };
  const warn = inForce<number>(ctx, 'backup.warn_days');
  if (warn === 0) return null;
  // A company without a backup is measured from its first entry on; an empty one has nothing to lose.
  const from = newest?.created_at ?? (ctx.store.db.prepare("SELECT MIN(created_at) AS at FROM journal_entry WHERE workspace_id = ? AND status <> 'draft'").get(ctx.workspaceId) as { at: string | null }).at;
  if (from === null || Date.parse(at) - Date.parse(from) < warn * DAY_MS) return null;
  return { what: 'late', since: new Date(Date.parse(from) + warn * DAY_MS).toISOString(), days };
}

/** The last due day, when no sound backup was made since it was due (or since the schedule was set, if that is later). */
function missingSince(ctx: WorkspaceContext, at: string, newest: StoredBackup | undefined): Omit<BackupTrouble, 'days'> | null {
  const { due, dueAt } = planOf(ctx, at);
  if (due === null) return null;
  const now = Date.parse(at);
  if (newest !== undefined && Date.parse(newest.created_at) >= dueAt) return null;
  // The day's own backup counts whenever it was made: the hour may have been moved since.
  if (storedBackups(ctx.store.db, ctx.workspaceId).some((b) => b.due_on === due && isSound(b) && Date.parse(b.created_at) <= now + CLOCK_SLACK_MS)) return null;
  if (!schedulerRunsIn(ctx)) return { what: 'stopped', since: new Date(dueAt).toISOString(), dueOn: due };
  const failure = failureOf(ctx);
  if (failure?.due_on === due) return { what: 'failed', since: failure.first_at, dueOn: due, error: failure.error_code };
  const set = ctx.store.db
    .prepare("SELECT MAX(updated_at) AS at FROM workspace_setting WHERE workspace_id = ? AND key IN ('backup.schedule', 'backup.hour', 'backup.weekday', ?) AND updated_at <= ?")
    .get(ctx.workspaceId, AUTOMATION_SCHEDULER_SETTING, at) as { at: string | null };
  const from = Math.max(dueAt, set.at === null ? dueAt : Date.parse(set.at));
  return now - from < LATE_HOURS * HOUR_MS ? null : { what: 'missing', since: new Date(from).toISOString(), dueOn: due };
}

/** `backup.restore_drill`: nobody tried for as long as the company allows, and there is a backup to try. */
function drillItems(ctx: WorkspaceContext): AttentionItem[] {
  const { dueAt, lastAt } = restoreDrill(ctx);
  if (dueAt === null || dueAt > ctx.clock.now() || newestWayBack(ctx) === undefined) return [];
  return [
    {
      queueId: 'backup_trouble',
      entityKind: BACKUP_ENTITY_KIND,
      entityId: 'drill',
      titleKey: lastAt === null ? 'attention.item.backupTrouble.neverTried' : 'attention.item.backupTrouble.tryAgain',
      titleParams: lastAt === null ? {} : { date: hourOf(ctx, lastAt).day },
      since: dueAt,
      urgency: 'open',
      deepLink: { route: '/operations/backups', params: {} },
      reasonCode: null,
    },
  ];
}

const items = (ctx: WorkspaceContext): AttentionItem[] => [...troubleItems(ctx), ...drillItems(ctx)];

function troubleItems(ctx: WorkspaceContext): AttentionItem[] {
  const t = backupTrouble(ctx);
  if (t === null) return [];
  return [
    {
      queueId: 'backup_trouble',
      entityKind: BACKUP_ENTITY_KIND,
      entityId: t.what === 'late' ? 'newest' : `schedule-${t.dueOn ?? ''}`,
      titleKey: t.what !== 'late' ? `attention.item.backupTrouble.${t.what}` : t.days === null ? 'attention.item.backupTrouble.none' : 'attention.item.backupTrouble.late',
      titleParams: t.what !== 'late' ? { date: t.dueOn ?? '' } : { count: t.days ?? 0 },
      since: t.since,
      urgency: 'open',
      deepLink: { route: '/operations/backups', params: {} },
      reasonCode: t.error ?? null,
    },
  ];
}

export const backupTroubleProvider: QueueProvider = {
  queueId: 'backup_trouble',
  labelKey: 'attention.queue.backupTrouble',
  area: 'system',
  kind: 'do',
  readCapability: RIGHT,
  rank: 31.5,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/operations/backups',
  count: (ctx) => items(ctx).length,
  list: (ctx, { limit }) => items(ctx).slice(0, limit),
};
