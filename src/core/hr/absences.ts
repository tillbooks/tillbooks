/**
 * E02, absences (US-E02.2). Record vacation / sick / other, cancel by status flip, list self-scoped.
 *
 * Writes gate on `hr.manage`. The list gates on `hr.read` at the boundary and then SELF-SCOPES:
 * without `hr.manage` the caller receives only their own linked employee's rows, because sick leave
 * is health data (revDSG Art. 5 lit. c Ziff. 2) and a colleague's absence existing at all is itself
 * the sensitive fact. An overlapping absence is ACCEPTED with an `overlap:true` warning (real life
 * overlaps: a half-day sick during vacation), never silently merged.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { requireString, requireDate, optionalText } from '../ledger/inputGuards.js';
import { applySavedView } from '../customization/views.js';
import { isAbsenceKind } from './enums.js';
import { getSetting } from '../settings/settings.js';
import { ownEmployeeId } from './reads.js';
import { widensList } from '../access/recordReaders.js';
import type { AbsenceRow } from './reads.js';

export interface AbsenceRecordInput {
  employeeId: string;
  kind: string;
  fromDate: string;
  /** sp-abs-open-end (D240): absent for an absence with no end yet (a long sickness); `hr_absence_end` closes it. */
  toDate?: string;
  /** sp-abs-halfday (D240): a half day, `am` or `pm`, on a single date. */
  halfDay?: 'am' | 'pm';
  /** sp-abs-hours (D240, `hr.absence_hours` off): the hours of a partial day, up to 24. */
  hours?: number;
  notes?: string;
  idempotencyKey: string;
}

/** The stored end of an absence that has none yet; the echo shows it as `toDate: null, openEnd: true`. */
export const OPEN_END = '9999-12-31';

function employeeExists(ctx: WorkspaceContext, employeeId: string): boolean {
  const row = ctx.store.db
    .prepare('SELECT id FROM employee WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, employeeId) as { id: string } | undefined;
  return row !== undefined;
}

/** Does this range intersect an existing recorded absence for the same employee? */
function overlaps(ctx: WorkspaceContext, employeeId: string, from: string, to: string): boolean {
  const row = ctx.store.db
    .prepare(
      `SELECT 1 AS hit FROM absence
        WHERE workspace_id = ? AND employee_id = ? AND status = 'recorded'
          AND from_date <= ? AND to_date >= ?
        LIMIT 1`,
    )
    .get(ctx.workspaceId, employeeId, to, from) as { hit: number } | undefined;
  return row !== undefined;
}

export function recordAbsence(ctx: WorkspaceContext, input: AbsenceRecordInput): Result {
  const capable = ctx.capabilities.assert('hr.manage');
  if (!capable.ok) return capable;

  const guard =
    requireString(input.employeeId, 'employeeId') ??
    requireDate(input.fromDate, 'fromDate') ??
    (input.toDate !== undefined ? requireDate(input.toDate, 'toDate') : null) ??
    optionalText(input.notes, 'notes') ??
    requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  if (!isAbsenceKind(input.kind)) return err('invalid_kind', { field: 'kind', value: input.kind });
  const openEnd = input.toDate === undefined;
  const toDate = openEnd ? OPEN_END : (input.toDate as string);
  if (input.fromDate > toDate) return err('invalid_dates', { fromDate: input.fromDate, toDate });
  if (input.halfDay !== undefined) {
    if (input.halfDay !== 'am' && input.halfDay !== 'pm') return err('invalid_input', { field: 'halfDay', value: input.halfDay });
    if (openEnd || toDate !== input.fromDate) return err('invalid_dates', { field: 'halfDay', hint: 'a half day is one date: fromDate equals toDate' });
  }
  let hoursMilli: number | null = null;
  if (input.hours !== undefined) {
    if (getSetting<string>(ctx, 'hr.absence_hours') !== 'on') return err('setting_off', { key: 'hr.absence_hours' });
    if (typeof input.hours !== 'number' || !Number.isFinite(input.hours) || input.hours <= 0 || input.hours > 24) return err('invalid_input', { field: 'hours', value: input.hours });
    if (openEnd || toDate !== input.fromDate) return err('invalid_dates', { field: 'hours', hint: 'hours are for one date' });
    hoursMilli = Math.round(input.hours * 1000);
  }
  // §H-TENANT: an unknown or foreign employee gets the same answer.
  if (!employeeExists(ctx, input.employeeId)) return err('not_found', { employeeId: input.employeeId });

  const scopedKey = JSON.stringify(['hr_absence_record', input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'hr_absence_record');
  if (replayed !== undefined) return replayed;
  const holder = ctx.store.db
    .prepare('SELECT id FROM absence WHERE workspace_id = ? AND idempotency_key = ?')
    .get(ctx.workspaceId, input.idempotencyKey) as { id: string } | undefined;
  if (holder !== undefined) {
    return err('idempotency_key_conflict', { idempotencyKey: input.idempotencyKey, absenceId: holder.id });
  }

  const overlap = overlaps(ctx, input.employeeId, input.fromDate, toDate);
  // sp-emp-ended (D240): an absence after the person's exit date warns (it is recorded all the same).
  const exit = (ctx.store.db.prepare('SELECT ends_on FROM employee WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.employeeId) as { ends_on: string | null }).ends_on;
  const warnings = exit !== null && input.fromDate > exit ? [{ code: 'after_exit', endsOn: exit }] : [];
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'hr_absence_record', () => {
    const id = ctx.ids.next('abs');
    const now = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO absence (id, workspace_id, employee_id, kind, from_date, to_date, status, notes,
                              idempotency_key, created_by, created_at, half_day, open_end, hours_milli)
         VALUES (?, ?, ?, ?, ?, ?, 'recorded', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, input.employeeId, input.kind, input.fromDate, toDate, input.notes ?? null, input.idempotencyKey, ctx.actor, now, input.halfDay ?? null, openEnd ? 1 : 0, hoursMilli);
    ctx.audit.record({ entityKind: 'absence', entityId: id, action: 'create', actor: ctx.actor, at: now });
    return ok({ absenceId: id, overlap, ...(warnings.length > 0 ? { warnings } : {}), absence: absenceEcho(readAbsence(ctx, id) as AbsenceRow) });
  });
}

export interface AbsenceCancelInput {
  absenceId: string;
  idempotencyKey: string;
}

function readAbsence(ctx: WorkspaceContext, id: string): AbsenceRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM absence WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as AbsenceRow | undefined;
}

function absenceEcho(row: AbsenceRow): Record<string, unknown> {
  return {
    id: row.id,
    employeeId: row.employee_id,
    kind: row.kind,
    fromDate: row.from_date,
    toDate: row.open_end === 1 ? null : row.to_date,
    openEnd: row.open_end === 1,
    halfDay: row.half_day ?? null,
    hours: row.hours_milli === null || row.hours_milli === undefined ? null : row.hours_milli / 1000,
    status: row.status,
    notes: row.notes,
  };
}

export interface AbsenceEndInput {
  absenceId: string;
  toDate: string;
  idempotencyKey: string;
}

/** sp-abs-open-end (D240): an absence recorded with no end gets its last day, once. */
export function endAbsence(ctx: WorkspaceContext, input: AbsenceEndInput): Result {
  const capable = ctx.capabilities.assert('hr.manage');
  if (!capable.ok) return capable;
  const guard = requireString(input.absenceId, 'absenceId') ?? requireDate(input.toDate, 'toDate') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const scopedKey = JSON.stringify(['hr_absence_end', input.absenceId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'hr_absence_end');
  if (replayed !== undefined) return replayed;
  const row = readAbsence(ctx, input.absenceId);
  if (row === undefined) return err('not_found', { absenceId: input.absenceId });
  if (row.status !== 'recorded' || row.open_end !== 1) return err('invalid_transition', { absenceId: row.id, reason: row.open_end === 1 ? row.status : 'has_end' });
  if (input.toDate < row.from_date) return err('invalid_dates', { fromDate: row.from_date, toDate: input.toDate });
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'hr_absence_end', () => {
    const now = ctx.clock.now();
    ctx.store.db.prepare("UPDATE absence SET to_date = ?, open_end = 0 WHERE workspace_id = ? AND id = ? AND open_end = 1").run(input.toDate, ctx.workspaceId, row.id);
    ctx.audit.record({ entityKind: 'absence', entityId: row.id, action: 'end', actor: ctx.actor, at: now });
    return ok({ absenceId: row.id, absence: absenceEcho(readAbsence(ctx, row.id) as AbsenceRow) });
  });
}

export function cancelAbsence(ctx: WorkspaceContext, input: AbsenceCancelInput): Result {
  const capable = ctx.capabilities.assert('hr.manage');
  if (!capable.ok) return capable;
  const guard = requireString(input.absenceId, 'absenceId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;

  const scopedKey = JSON.stringify(['hr_absence_cancel', input.absenceId, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'hr_absence_cancel');
  if (replayed !== undefined) return replayed;

  const row = readAbsence(ctx, input.absenceId);
  if (row === undefined) return err('not_found', { absenceId: input.absenceId });
  if (row.status === 'cancelled') return ok({ absenceId: row.id, absence: absenceEcho(row) });

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'hr_absence_cancel', () => {
    const now = ctx.clock.now();
    ctx.store.db.prepare("UPDATE absence SET status = 'cancelled', cancelled_at = ? WHERE workspace_id = ? AND id = ?").run(now, ctx.workspaceId, row.id);
    ctx.audit.record({ entityKind: 'absence', entityId: row.id, action: 'cancel', actor: ctx.actor, at: now });
    return ok({ absenceId: row.id, absence: absenceEcho({ ...row, status: 'cancelled' }) });
  });
}

export interface AbsenceListInput {
  employeeId?: string;
  from?: string;
  to?: string;
  savedViewId?: string;
}

export function listAbsences(ctx: WorkspaceContext, input: AbsenceListInput): Result {
  // The G00 saved-view seam merges a stored `absence` view's filters under the explicit ones. The
  // self-scoping filter is applied AFTER, so a view can only ever NARROW to the caller's own rows,
  // never widen (spec §5: self-scope binds before any view filter).
  const viewed = applySavedView(ctx, 'absence', {
    ...(input.employeeId !== undefined ? { employeeId: input.employeeId } : {}),
    ...(input.from !== undefined ? { from: input.from } : {}),
    ...(input.to !== undefined ? { to: input.to } : {}),
    ...(input.savedViewId !== undefined ? { savedViewId: input.savedViewId } : {}),
  });
  if (!viewed.ok) return viewed;
  const merged = viewed.filter as { employeeId?: string; from?: string; to?: string };

  const full = widensList(ctx, 'absence');
  let scopedEmployee: string | null | undefined;
  if (full) {
    scopedEmployee = merged.employeeId ?? undefined;
  } else {
    const own = ownEmployeeId(ctx);
    if (own === null) return ok({ absences: [], selfScoped: true });
    if (merged.employeeId !== undefined && merged.employeeId !== own) return ok({ absences: [], selfScoped: true });
    scopedEmployee = own;
  }

  const clauses: string[] = ['workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (scopedEmployee !== undefined) {
    clauses.push('employee_id = ?');
    params.push(scopedEmployee);
  }
  if (typeof merged.from === 'string') {
    clauses.push('to_date >= ?');
    params.push(merged.from);
  }
  if (typeof merged.to === 'string') {
    clauses.push('from_date <= ?');
    params.push(merged.to);
  }
  const rows = ctx.store.db
    .prepare(`SELECT * FROM absence WHERE ${clauses.join(' AND ')} ORDER BY from_date DESC, id`)
    .all(...params) as AbsenceRow[];
  return ok({ absences: rows.map(absenceEcho), selfScoped: !full });
}
