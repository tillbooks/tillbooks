/**
 * What share of a full job a person works, on a day (lohn-4; `docs/planning/lane-rulings/lohn-4/job-share.md`).
 *
 * `employee_job_share` keeps one row per change, in the order it was made (`seq`), never updated or deleted:
 * `valid_from` is the day the share counts from, or NULL for «since the beginning», which ends every row before it (what lay
 * ahead is written again after it, so a change never takes back one that has not come yet).
 * On a day counts the row with the latest `valid_from` on or before it, and of two with the same day the later one.
 *
 * This module is the only one that reads the rows. `employee.employment_pct` holds the share of the day the record was
 * last written; no figure reads it, only a person without a row (a record restored from an older book) falls back to it.
 */

import type { WorkspaceContext } from '../context.js';
import { bookToday } from '../time/day.js';

/** A share and the day it counts from; null: since the beginning. */
export interface JobShare {
  readonly from: string | null;
  readonly pct: number;
}

interface ShareRow {
  employee_id: string;
  valid_from: string | null;
  pct: number;
  entered_on: string | null;
  entered_at: string;
}

/** The shares that count, oldest first, from the rows in the order they were made. */
export function sharesFrom(rows: readonly { readonly valid_from: string | null; readonly pct: number }[]): JobShare[] {
  const byDay = new Map<string | null, number>();
  for (const r of rows) {
    if (r.valid_from === null) byDay.clear();
    byDay.set(r.valid_from, r.pct);
  }
  return [...byDay].map(([from, pct]) => ({ from, pct })).sort((a, b) => ((a.from ?? '') < (b.from ?? '') ? -1 : 1));
}

/** The share on a day. */
export function shareOn(shares: readonly JobShare[], day: string): number {
  let pct = (shares[0] as JobShare).pct;
  for (const s of shares) if (s.from === null || s.from <= day) pct = s.pct;
  return pct;
}

interface PersonShare {
  readonly id: string;
  readonly employment_pct: number;
}

const rowsOf = (ctx: WorkspaceContext, employeeId: string): ShareRow[] =>
  ctx.store.db.prepare('SELECT employee_id, valid_from, pct, entered_on, entered_at FROM employee_job_share WHERE workspace_id = ? AND employee_id = ? ORDER BY seq').all(ctx.workspaceId, employeeId) as ShareRow[];

/** Every share of these people, by id, in one read; `person.employment_pct` as the record holds it. */
export function jobSharesOf(ctx: WorkspaceContext, people: readonly PersonShare[]): Map<string, JobShare[]> {
  const rows = new Map<string, ShareRow[]>();
  const read = people.length === 1
    ? rowsOf(ctx, (people[0] as PersonShare).id)
    : (ctx.store.db.prepare('SELECT employee_id, valid_from, pct, entered_on, entered_at FROM employee_job_share WHERE workspace_id = ? ORDER BY employee_id, seq').all(ctx.workspaceId) as ShareRow[]);
  for (const r of read) {
    const own = rows.get(r.employee_id);
    if (own === undefined) rows.set(r.employee_id, [r]);
    else own.push(r);
  }
  return new Map(people.map((p) => [p.id, sharesFrom(rows.get(p.id) ?? [{ valid_from: null, pct: p.employment_pct }])]));
}

/** The records with the share of `day` in the place of the stored one. */
export function withShareOn<T extends PersonShare>(ctx: WorkspaceContext, people: readonly T[], day: string = bookToday(ctx)): T[] {
  if (people.length === 0) return [];
  const shares = jobSharesOf(ctx, people);
  return people.map((p) => ({ ...p, employment_pct: shareOn(shares.get(p.id) as JobShare[], day) }));
}

/** The shares as the book knew them at `at` (an ISO timestamp); an upgraded book knew the first row all along. */
export function jobSharesKnownAt(ctx: WorkspaceContext, employeeId: string, at: string): JobShare[] {
  const rows = rowsOf(ctx, employeeId);
  const known = rows.filter((r) => r.entered_at <= at);
  return sharesFrom(known.length > 0 ? known : rows.slice(0, 1));
}

/** One more row, in the caller's transaction. */
export function addJobShare(ctx: WorkspaceContext, employeeId: string, share: JobShare): void {
  ctx.store.db
    .prepare(
      `INSERT INTO employee_job_share (id, workspace_id, employee_id, seq, valid_from, pct, entered_on, entered_by, entered_at)
       SELECT ?, ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ?, ? FROM employee_job_share WHERE workspace_id = ? AND employee_id = ?`,
    )
    .run(ctx.ids.next('empj'), ctx.workspaceId, employeeId, share.from, share.pct, bookToday(ctx), ctx.actor, ctx.clock.now(), ctx.workspaceId, employeeId);
}

/** `hr.job_share_change`: from which day a new share counts when the call names none. */
export type JobShareChange = 'today' | 'ask' | 'whole';

/** What a change makes: the rows to write, and what it says. */
export interface ShareChange {
  readonly rows: readonly JobShare[];
  readonly said: JobShare;
  /** The share that counted on that day until now. */
  readonly before: number;
}

/**
 * The change a call asks for, `null` when nothing would change, or `'day_missing'`. `from`: the day the call names, `start` for the
 * time since the beginning, undefined for none. Without a day it counts from today, unless the share of today was itself entered
 * today: then it corrects that entry and takes its day. A named day is always kept, also where the share is the same until another
 * change is entered before it. No change takes back one that lies ahead.
 */
export function shareChange(ctx: WorkspaceContext, person: PersonShare, pct: number, from: string | undefined, without: JobShareChange): ShareChange | null | 'day_missing' {
  const shares = jobSharesOf(ctx, [person]).get(person.id) as JobShare[];
  const today = bookToday(ctx);
  const since = (day: string | null): ShareChange | null => {
    const said = { from: day, pct };
    if (day !== null) return shares.some((s) => s.from === day && s.pct === pct) ? null : { rows: [said], said, before: shareOn(shares, day) };
    const ahead = shares.filter((s) => s.from !== null && s.from > today);
    return shares.every((s) => s.pct === pct || ahead.includes(s)) ? null : { rows: [said, ...ahead], said, before: (shares[0] as JobShare).pct };
  };
  if (from !== undefined) return since(from === 'start' ? null : from);
  if (shareOn(shares, today) === pct) return null;
  if (without === 'ask') return 'day_missing';
  if (without === 'whole') return since(null);
  const standing = shares.findLast((s) => s.from === null || s.from <= today) as JobShare;
  const entry = rowsOf(ctx, person.id).findLast((r) => r.valid_from === standing.from);
  return since(entry?.entered_on === today ? standing.from : today);
}
