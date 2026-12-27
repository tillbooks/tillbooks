/**
 * Q04, Lohnstammdaten: the payroll profile of a person, the payroll side of an absence, and the holiday
 * balance (Pattern P1: pure `(ctx, input) -> Result` verbs). TILL computes no wage (D242, decision l1).
 *
 * VERSIONED AND APPEND-ONLY (lo-emp-dated). `setPayrollProfile` appends a full snapshot: the version in force
 * on `validFrom` with the patch laid over it (a field set to null is cleared). The current profile is the
 * newest version with `valid_from <= today`. Under `hr.dated_changes=off` (default) a `validFrom` other than
 * today is refused, so the profile behaves like an ordinary record whose history is kept.
 *
 * WHO MAY DO WHAT. Writes need `hr.manage`; naming a SENSITIVE field (`profileFields.ts`) also needs
 * `hr.sensitive`, checked BEFORE anything is written. A version written by someone without `hr.sensitive`
 * carries the sensitive fields of the version it was built on, unseen. Reads need `hr.read`; the sensitive
 * fields (and the reference age, which is derived from them) come back only with `includeSensitive` AND
 * `hr.sensitive`, else `sensitiveRestricted: true` (the E02 masking rule).
 *
 * §H-TENANT on every query: an unknown or foreign employee or absence is one `not_found`.
 */

import { PUBLIC_HOLIDAY_FORMS, absenceDays, daysAWeek, evenWeek, inFullDays, parseWorkDays, publicHolidays } from './absenceDays.js';
import type { CountedAbsence, WeekWorth } from './absenceDays.js';
import { jobSharesKnownAt, jobSharesOf, shareOn, withShareOn } from '../hr/jobShares.js';
import type { JobShare } from '../hr/jobShares.js';
import { WORKING_FIELDS, saysOf, shareStarts, wordOn, wordsOf, workingAt, workingFieldsOf, workingOn } from './workingTime.js';
import type { Agreed, Word, WorkingField, WorkingFields } from './workingTime.js';
import type { WorkspaceContext } from '../context.js';
import { employedWithin, employmentsOfAll, employmentsOrRecord } from '../hr/employments.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { ahvCheckOf } from './ahv.js';
import { PROFILE_FIELDS, SENSITIVE_PROFILE_RIGHT, profileField, fieldProblem, isSensitiveField, type QstCodeCheck } from './profileFields.js';

/** `payroll.qst_code_check` (li-qst-letters): `law` (default) or `shape`. */
export function qstCodeCheck(ctx: WorkspaceContext): QstCodeCheck {
  return getSetting<string>(ctx, 'payroll.qst_code_check') === 'shape' ? 'shape' : 'law';
}
import { referenceAgeFor, parseReferenceAgeOverride, addYearsMonths } from './statutory/referenceAge.js';
import type { ReferenceAge, Sex } from './statutory/referenceAge.js';
import { holidayWeeksOn } from './statutory/holidayWeeks.js';
import { bookToday } from '../time/day.js';

export type ProfileData = Record<string, unknown>;

interface ProfileRow {
  id: string;
  workspace_id: string;
  employee_id: string;
  valid_from: string;
  personnel_number: string | null;
  data: string;
  actor: string;
  created_at: string;
  /** Working days and hours beside the snapshot (`workingTime.ts`). */
  working_time: string | null;
}

interface EmployeeLite {
  id: string;
  first_name: string;
  last_name: string;
  ahv_nr: string | null;
  employment_pct: number;
  starts_on: string;
  ends_on: string | null;
  archived: number;
  actor_ref: string | null;
  contact_id: string | null;
}

function holds(ctx: WorkspaceContext, capability: string): boolean {
  return ctx.capabilities.assert(capability).ok;
}

export function todayOf(ctx: WorkspaceContext): string {
  return bookToday(ctx);
}

function isCalendarDate(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

function readEmployee(ctx: WorkspaceContext, employeeId: string): EmployeeLite | undefined {
  const row = ctx.store.db
    .prepare(
      'SELECT id, first_name, last_name, ahv_nr, employment_pct, starts_on, ends_on, archived, actor_ref, contact_id FROM employee WHERE workspace_id = ? AND id = ?',
    )
    .get(ctx.workspaceId, employeeId) as EmployeeLite | undefined;
  return row === undefined ? undefined : withShareOn(ctx, [row])[0];
}

function parseData(row: ProfileRow): ProfileData {
  try {
    const v = JSON.parse(row.data) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as ProfileData) : {};
  } catch {
    return {};
  }
}

/** The version in force on `day` (the newest `valid_from <= day`, ties to the later row), or undefined. */
function versionOn(ctx: WorkspaceContext, employeeId: string, day: string): ProfileRow | undefined {
  return ctx.store.db
    .prepare(
      `SELECT * FROM payroll_profile WHERE workspace_id = ? AND employee_id = ? AND valid_from <= ?
        ORDER BY valid_from DESC, created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, employeeId, day) as ProfileRow | undefined;
}

/** Every version of a person's profile, newest first (by validity, then by write). */
function versionsOf(ctx: WorkspaceContext, employeeId: string): ProfileRow[] {
  return ctx.store.db
    .prepare('SELECT * FROM payroll_profile WHERE workspace_id = ? AND employee_id = ? ORDER BY valid_from DESC, created_at DESC, rowid DESC')
    .all(ctx.workspaceId, employeeId) as ProfileRow[];
}

const oldestFirst = (rows: readonly ProfileRow[]): ProfileRow[] => [...rows].reverse();
/** What the versions (newest first, as `versionsOf` reads them) said about working days and hours. */
function wordsIn(ctx: WorkspaceContext, rows: readonly ProfileRow[]): Word[] {
  return wordsOf(
    oldestFirst(rows).map((r) => ({
      id: r.id,
      day: r.valid_from,
      data: parseData(r),
      working: r.working_time,
      home: r.working_time === null ? (jobSharesKnownAt(ctx, r.employee_id, r.created_at)[0]?.pct ?? 100) : 0,
    })),
  );
}

/** The job shares of one person. */
function sharesOf(ctx: WorkspaceContext, employeeId: string): JobShare[] {
  const row = ctx.store.db.prepare('SELECT id, employment_pct FROM employee WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, employeeId) as { id: string; employment_pct: number } | undefined;
  return row === undefined ? [{ from: null, pct: 100 }] : (jobSharesOf(ctx, [row]).get(row.id) as JobShare[]);
}

const withWorking = (data: ProfileData, working: WorkingFields): ProfileData => {
  const { weeklyHours: _hours, workDays: _days, ...rest } = data;
  return { ...rest, ...working };
};

/**
 * The profile data in force on `day`, or null: the version of that day, with the working days and hours that count on it. Those
 * agreed for a job share come with the share and go with it.
 */
export function profileDataOn(ctx: WorkspaceContext, employeeId: string, day: string): ProfileData | null {
  const row = versionOn(ctx, employeeId, day);
  if (row === undefined) return null;
  const rows = versionsOf(ctx, employeeId);
  if (rows.every((r) => r.working_time === null)) return parseData(row);
  return withWorking(parseData(row), workingOn(wordsIn(ctx, rows), sharesOf(ctx, employeeId), day));
}

/** The profile data a person was first entered with, or null: what the book says about the time before it. */
export function firstProfileData(ctx: WorkspaceContext, employeeId: string): ProfileData | null {
  const row = versionsOf(ctx, employeeId).pop();
  return row === undefined ? null : parseData(row);
}

/** The days from which a version of a person's profile holds. */
export function profileStarts(ctx: WorkspaceContext, employeeId: string): string[] {
  return (ctx.store.db.prepare('SELECT DISTINCT valid_from FROM payroll_profile WHERE workspace_id = ? AND employee_id = ?').all(ctx.workspaceId, employeeId) as { valid_from: string }[]).map((r) => r.valid_from);
}

/** The profile versions WRITTEN after `since` (an ISO timestamp), oldest first, for the mutation detail; `says`: which of working days and hours it spoke of. */
export function profileVersionsWrittenSince(ctx: WorkspaceContext, employeeId: string, since: string): Array<{ validFrom: string; createdAt: string; data: ProfileData; says: readonly string[] }> {
  const rows = ctx.store.db
    .prepare('SELECT * FROM payroll_profile WHERE workspace_id = ? AND employee_id = ? AND created_at > ? ORDER BY created_at, rowid')
    .all(ctx.workspaceId, employeeId, since) as ProfileRow[];
  return rows.map((r) => ({ validFrom: r.valid_from, createdAt: r.created_at, data: parseData(r), says: saysOf(r.working_time) }));
}

/**
 * The profile data as it was KNOWN at `at` (an ISO timestamp) for the day `day`: versions written up to then. Working days and hours
 * agreed for a job share are those that counted at `at`: a share that began since is a change since.
 */
export function profileDataKnownAt(ctx: WorkspaceContext, employeeId: string, day: string, at: string): ProfileData | null {
  const rows = versionsOf(ctx, employeeId).filter((r) => r.created_at <= at);
  const row = rows.find((r) => r.valid_from <= day);
  if (row === undefined) return null;
  if (rows.every((r) => r.working_time === null)) return parseData(row);
  return withWorking(parseData(row), workingOn(wordsIn(ctx, rows), jobSharesKnownAt(ctx, employeeId, at), bookToday(ctx, at)));
}

/** Drop the sensitive fields from a snapshot. */
export function withoutSensitive(data: ProfileData): ProfileData {
  const out: ProfileData = {};
  for (const [k, v] of Object.entries(data)) if (!isSensitiveField(k)) out[k] = v;
  return out;
}

function referenceAgeOf(ctx: WorkspaceContext, data: ProfileData): { referenceAge: ReferenceAge | null; overrideInvalid: boolean } {
  const birth = data.birthDate;
  const sex = data.sex;
  if (typeof birth !== 'string' || (sex !== 'f' && sex !== 'm')) return { referenceAge: null, overrideInvalid: false };
  const parsed = parseReferenceAgeOverride(getSetting<string>(ctx, 'statutory.reference_age'));
  const override = parsed === 'invalid' ? null : parsed;
  return { referenceAge: referenceAgeFor(birth, sex as Sex, override), overrideInvalid: parsed === 'invalid' };
}

/** Weekly hours: the stored value, else the Pensum of the workspace's full-time week (`hr.full_time_hours`). */
export function weeklyHoursOf(ctx: WorkspaceContext, data: ProfileData, employmentPct: number): { weeklyHours: number; derived: boolean } {
  if (typeof data.weeklyHours === 'number') return { weeklyHours: data.weeklyHours, derived: false };
  const full = getSetting<number>(ctx, 'hr.full_time_hours');
  return { weeklyHours: Math.round(full * employmentPct) / 100, derived: true };
}

// --- Write ---------------------------------------------------------------------------------------

export interface PayrollProfileSetInput {
  employeeId: string;
  profile: Record<string, unknown>;
  validFrom?: string;
  /** The job share (today's or one ahead) the working days and hours of the call are agreed for; null: they count from the version's own day. */
  forJobShare?: number | null;
  idempotencyKey: string;
}

/**
 * The job share the call's working days and hours are for, when it names neither a share nor a day: while a new share lies ahead,
 * what was changed (the hours, else the days) is compared, and nearer to a share ahead than to today's it was agreed for that one.
 */
function shareMeant(ctx: WorkspaceContext, shares: readonly JobShare[], changed: WorkingFields, today: string): number {
  const own = shareOn(shares, today);
  const days = parseWorkDays(changed.workDays);
  const stated = typeof changed.weeklyHours === 'number' ? (changed.weeklyHours / getSetting<number>(ctx, 'hr.full_time_hours')) * 100 : days === null ? null : daysAWeek(days) * 20;
  if (stated === null) return own;
  return shares.filter((s) => s.from !== null && s.from > today).reduce((a, s) => (Math.abs(stated - s.pct) < Math.abs(stated - a) ? s.pct : a), own);
}

function nextPersonnelNumber(ctx: WorkspaceContext): string {
  const rows = ctx.store.db
    .prepare('SELECT DISTINCT personnel_number AS n FROM payroll_profile WHERE workspace_id = ? AND personnel_number IS NOT NULL')
    .all(ctx.workspaceId) as Array<{ n: string }>;
  let max = 0;
  for (const r of rows) if (/^\d{1,9}$/.test(r.n)) max = Math.max(max, Number(r.n));
  return String(max + 1);
}

/** The other employee whose CURRENT profile carries this number, if any. */
function numberHolder(ctx: WorkspaceContext, employeeId: string, number: string): string | null {
  const rows = ctx.store.db
    .prepare('SELECT DISTINCT employee_id FROM payroll_profile WHERE workspace_id = ? AND personnel_number = ? AND employee_id <> ?')
    .all(ctx.workspaceId, number, employeeId) as Array<{ employee_id: string }>;
  const today = todayOf(ctx);
  for (const r of rows) {
    const current = versionOn(ctx, r.employee_id, today) ?? versionsOf(ctx, r.employee_id)[0];
    if (current?.personnel_number === number) return r.employee_id;
  }
  return null;
}

export function setPayrollProfile(ctx: WorkspaceContext, input: PayrollProfileSetInput): Result {
  const capable = ctx.capabilities.assert('hr.manage');
  if (!capable.ok) return err('forbidden', { capability: 'hr.manage' });
  if (typeof input.employeeId !== 'string' || input.employeeId === '') return err('invalid_input', { field: 'employeeId' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey === '') return err('invalid_input', { field: 'idempotencyKey' });
  if (typeof input.profile !== 'object' || input.profile === null || Array.isArray(input.profile)) return err('invalid_input', { field: 'profile' });

  const today = todayOf(ctx);
  const validFrom = input.validFrom ?? today;
  if (!isCalendarDate(validFrom)) return err('invalid_input', { field: 'validFrom' });
  if (validFrom !== today && getSetting<string>(ctx, 'hr.dated_changes') !== 'on') {
    return err('invalid_input', { field: 'validFrom', setting: 'hr.dated_changes', value: 'off', reason: 'dated_changes_off' });
  }

  // Shape, gate and setting checks BEFORE any write (tx-atomicity), in the field list's order.
  const patch = input.profile;
  const knownCostCenter = (code: string): boolean =>
    ctx.store.db.prepare('SELECT 1 AS hit FROM cost_center WHERE workspace_id = ? AND code = ? AND archived = 0').get(ctx.workspaceId, code) !== undefined;
  for (const key of Object.keys(patch)) {
    const def = profileField(key);
    if (def === undefined) return err('invalid_input', { field: `profile.${key}`, allowed: PROFILE_FIELDS.map((f) => f.key) });
    if (def.sensitive && !holds(ctx, SENSITIVE_PROFILE_RIGHT)) return err('forbidden', { field: key, capability: SENSITIVE_PROFILE_RIGHT });
    if (def.setting !== undefined && patch[key] !== null && getSetting<string>(ctx, def.setting) !== 'on') {
      return err('feature_off', { field: key, setting: def.setting });
    }
    const problem = fieldProblem(def, patch[key], knownCostCenter, qstCodeCheck(ctx));
    if (problem !== null) {
      if (problem.code === 'unknown_cost_center') return err('unknown_cost_center', { field: key, costCenter: problem.costCenter });
      return err('invalid_input', { field: `profile.${key}`, ...problem });
    }
  }

  // §H-TENANT: an unknown or foreign employee is one answer.
  const employee = readEmployee(ctx, input.employeeId);
  if (employee === undefined) return err('not_found', { employeeId: input.employeeId });

  const scopedKey = JSON.stringify(['payroll_profile_set', input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'payroll_profile_set');
  if (replayed !== undefined) return replayed;

  const base = versionOn(ctx, employee.id, validFrom);
  const rows = versionsOf(ctx, employee.id);
  const firstVersion = rows.length === 0;
  const before: ProfileData = profileDataOn(ctx, employee.id, validFrom) ?? {};
  const next: ProfileData = { ...before };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete next[k];
    else next[k] = v;
  }

  // The working days and hours: for today, for a named day, or for a job share (`workingTime.ts`).
  const shares = sharesOf(ctx, employee.id);
  const said = wordsIn(ctx, rows);
  const ownShare = shareOn(shares, today);
  const touched = WORKING_FIELDS.filter((k) => k in patch);
  const forShare = input.forJobShare;
  if (forShare !== undefined) {
    if (touched.length === 0) return err('invalid_input', { field: 'forJobShare', reason: 'say the weeklyHours or workDays it is about' });
    if (forShare !== null) {
      if (input.validFrom !== undefined) return err('invalid_input', { field: 'forJobShare', reason: 'name a day or a job share, not both' });
      const known = [ownShare, ...shares.filter((s) => s.from !== null && s.from > today).map((s) => s.pct)];
      if (!known.includes(forShare)) return err('invalid_input', { field: 'forJobShare', allowed: known, reason: 'the job share of today or one that lies ahead' });
    }
  }
  const named = input.validFrom !== undefined || forShare === null;
  const changed = touched.filter((k) => next[k] !== before[k]);
  const moving = shares.length > 1 || said.some((w) => w.share !== null);
  const share = typeof forShare === 'number' ? forShare : named || changed.length === 0 ? null : shareMeant(ctx, shares, Object.fromEntries(changed.map((k) => [k, next[k]])), today);
  let agreed: Agreed | null;
  if (share !== null && share !== ownShare) {
    // For a share ahead: beside the snapshot, which goes on saying what counts today. What is not said now was said for it before.
    const waiting = Object.fromEntries(WORKING_FIELDS.map((f) => [f, said.findLast((w) => w.field === f && w.share === share)?.value]));
    agreed = { share, from: null, ...workingFieldsOf({ ...waiting, ...Object.fromEntries(touched.map((k) => [k, patch[k]])) }) };
    for (const k of WORKING_FIELDS) {
      if (before[k] === undefined) delete next[k];
      else next[k] = before[k];
    }
  } else if (typeof forShare === 'number' || (share !== null && changed.some((f) => (wordOn(said, f, shares, today)?.share ?? null) !== null))) {
    agreed = { share: ownShare, from: today, ...workingFieldsOf(next) };
  } else if (!moving) {
    agreed = null;
  } else {
    const says = named ? touched : changed;
    agreed = says.length === 0 ? {} : { says, home: shareOn(shares, validFrom), ...(named ? { named: true as const } : {}), ...workingFieldsOf(Object.fromEntries(says.map((k) => [k, next[k]]))) };
  }

  let assignedNumber = false;
  if (next.personnelNumber === undefined && firstVersion && getSetting<string>(ctx, 'hr.personnel_number') === 'auto') {
    next.personnelNumber = nextPersonnelNumber(ctx);
    assignedNumber = true;
  }
  if (typeof next.personnelNumber === 'string') {
    const holder = numberHolder(ctx, employee.id, next.personnelNumber);
    if (holder !== null) return err('personnel_number_taken', { personnelNumber: next.personnelNumber, employeeId: holder });
  }

  // Ordered keys, so two equal snapshots serialise to the same text.
  const ordered: ProfileData = {};
  for (const f of PROFILE_FIELDS) if (next[f.key] !== undefined) ordered[f.key] = next[f.key];
  const text = JSON.stringify(ordered);
  const toShare = agreed?.share;
  const saysNothingNew =
    toShare !== undefined
      ? WORKING_FIELDS.every((f) => {
          const last = said.findLast((w) => w.field === f && w.share === toShare);
          return last !== undefined && last.value === agreed?.[f] && last.from === (agreed?.from ?? null);
        })
      : agreed?.says === undefined || base?.working_time === JSON.stringify(agreed);
  if (base !== undefined && base.valid_from === validFrom && base.data === text && saysNothingNew) {
    return ok({ employeeId: employee.id, unchanged: true, versionId: base.id, validFrom, ...(toShare !== undefined ? { forJobShare: toShare } : {}) });
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'payroll_profile_set', () => {
    const id = ctx.ids.next('ppr');
    const now = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO payroll_profile (id, workspace_id, employee_id, valid_from, personnel_number, data, idempotency_key, actor, created_at, working_time)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, employee.id, validFrom, typeof ordered.personnelNumber === 'string' ? ordered.personnelNumber : null, text, input.idempotencyKey, ctx.actor, now, agreed === null ? null : JSON.stringify(agreed));
    ctx.audit.record({ entityKind: 'payroll_profile', entityId: employee.id, action: 'payroll_profile_set', actor: ctx.actor, at: now });
    return ok({
      employeeId: employee.id,
      versionId: id,
      validFrom,
      current: validFrom <= today,
      ...(assignedNumber ? { personnelNumberAssigned: ordered.personnelNumber } : {}),
      changedFields: Object.keys(patch),
      ...(toShare !== undefined ? { forJobShare: toShare } : {}),
    });
  });
}

// --- Read ----------------------------------------------------------------------------------------

export interface PayrollProfileGetInput {
  employeeId: string;
  asOf?: string;
  history?: boolean;
  includeSensitive?: boolean;
}

function profileView(ctx: WorkspaceContext, employee: EmployeeLite, data: ProfileData, reveal: boolean): Record<string, unknown> {
  const hours = weeklyHoursOf(ctx, data, employee.employment_pct);
  const shown = reveal ? data : withoutSensitive(data);
  const ref = reveal ? referenceAgeOf(ctx, data) : { referenceAge: null, overrideInvalid: false };
  return {
    ...shown,
    weeklyHours: hours.weeklyHours,
    weeklyHoursDerived: hours.derived,
    nbuBelow8Hours: hours.weeklyHours < 8,
    workCantonDefault: data.workCanton === undefined,
    ...(reveal ? { referenceAge: ref.referenceAge, ...(ref.overrideInvalid ? { referenceAgeOverrideInvalid: true } : {}) } : {}),
  };
}

/** What a version of the history says for a job share, beside its snapshot. */
function agreedView(row: ProfileRow): Record<string, unknown> {
  const agreed = row.working_time === null ? {} : (JSON.parse(row.working_time) as Agreed);
  return agreed.share === undefined ? {} : { forJobShare: agreed.share, agreed: workingFieldsOf(agreed) };
}

/** The job share the days and hours of `day` were agreed for, and what waits for a share that lies ahead. */
function workingShares(ctx: WorkspaceContext, employeeId: string, day: string): Record<string, unknown> {
  const shares = sharesOf(ctx, employeeId);
  const said = wordsIn(ctx, versionsOf(ctx, employeeId));
  const forShareOn = (d: string): Word[] => WORKING_FIELDS.flatMap((f) => wordOn(said, f, shares, d) ?? []).filter((w) => w.share !== null);
  const standing = forShareOn(day)[0]?.share ?? null;
  const waiting = shareStarts(shares).filter((from) => from > day).flatMap((from) => {
    const words = forShareOn(from);
    return words.length === 0 ? [] : [{ forJobShare: words[0]?.share, from, ...workingFieldsOf(Object.fromEntries(words.map((w) => [w.field, w.value]))) }];
  });
  return { ...(standing !== null ? { forJobShare: standing } : {}), ...(waiting.length > 0 ? { workingTimeAhead: waiting } : {}) };
}

export function getPayrollProfile(ctx: WorkspaceContext, input: PayrollProfileGetInput): Result {
  const capable = ctx.capabilities.assert('hr.read');
  if (!capable.ok) return err('forbidden', { capability: 'hr.read' });
  if (typeof input.employeeId !== 'string' || input.employeeId === '') return err('invalid_input', { field: 'employeeId' });
  if (input.asOf !== undefined && !isCalendarDate(input.asOf)) return err('invalid_input', { field: 'asOf' });
  const employee = readEmployee(ctx, input.employeeId);
  if (employee === undefined) return err('not_found', { employeeId: input.employeeId });
  // Self-scope like E02's reads: without hr.manage only the caller's own linked person.
  if (!holds(ctx, 'hr.manage') && employee.actor_ref !== ctx.actor && employee.contact_id !== ctx.actor) {
    return err('not_found', { employeeId: input.employeeId });
  }

  const reveal = input.includeSensitive === true && holds(ctx, SENSITIVE_PROFILE_RIGHT);
  const day = input.asOf ?? todayOf(ctx);
  const row = versionOn(ctx, employee.id, day);
  const upcoming = ctx.store.db
    .prepare('SELECT valid_from FROM payroll_profile WHERE workspace_id = ? AND employee_id = ? AND valid_from > ? ORDER BY valid_from LIMIT 1')
    .get(ctx.workspaceId, employee.id, day) as { valid_from: string } | undefined;

  // lo-abs-payroll: the person's recorded absences of the asOf year with their Q04 percentages (the same
  // self-scope as E02's absence list: only a holder of hr.manage or the person themself gets here).
  const yearOf = day.slice(0, 4);
  const absences = (
    ctx.store.db
      .prepare(
        `SELECT id, kind, from_date, to_date FROM absence WHERE workspace_id = ? AND employee_id = ? AND status = 'recorded'
           AND from_date <= ? AND to_date >= ? ORDER BY from_date, id`,
      )
      .all(ctx.workspaceId, employee.id, `${yearOf}-12-31`, `${yearOf}-01-01`) as Array<{ id: string; kind: string; from_date: string; to_date: string }>
  ).map((a) => {
    const detail = absenceDetailOf(ctx, a.id);
    return { absenceId: a.id, kind: a.kind, fromDate: a.from_date, toDate: a.to_date, continuedPayPct: detail?.continuedPayPct ?? null, incapacityPct: detail?.incapacityPct ?? null };
  });

  const base = {
    employeeId: employee.id,
    asOf: day,
    absences,
    ahvCheck: ahvCheckOf(employee.ahv_nr),
    archived: employee.archived === 1,
    sensitiveRestricted: !reveal,
    nextChangeOn: upcoming?.valid_from ?? null,
  };
  const history =
    input.history === true
      ? versionsOf(ctx, employee.id).map((v) => ({
          versionId: v.id,
          validFrom: v.valid_from,
          writtenAt: v.created_at,
          actor: v.actor,
          ...agreedView(v),
          profile: reveal ? parseData(v) : withoutSensitive(parseData(v)),
        }))
      : undefined;
  if (row === undefined) {
    return ok({ ...base, profile: null, versionId: null, validFrom: null, ...(history !== undefined ? { history } : {}) });
  }
  return ok({
    ...base,
    versionId: row.id,
    validFrom: row.valid_from,
    profile: { ...profileView(ctx, { ...employee, employment_pct: shareOn(sharesOf(ctx, employee.id), day) }, profileDataOn(ctx, employee.id, day) ?? {}, reveal), ...workingShares(ctx, employee.id, day) },
    ...(history !== undefined ? { history } : {}),
  });
}

// --- Absence detail (lo-abs-payroll) --------------------------------------------------------------

export interface AbsenceDetailSetInput {
  absenceId: string;
  continuedPayPct?: number | null;
  incapacityPct?: number | null;
  idempotencyKey: string;
}

export interface AbsenceDetail {
  continuedPayPct: number | null;
  incapacityPct: number | null;
}

/** The newest detail of an absence, or null. */
export function absenceDetailOf(ctx: WorkspaceContext, absenceId: string): AbsenceDetail | null {
  const row = ctx.store.db
    .prepare('SELECT continued_pay_pct, incapacity_pct FROM payroll_absence_detail WHERE workspace_id = ? AND absence_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(ctx.workspaceId, absenceId) as { continued_pay_pct: number | null; incapacity_pct: number | null } | undefined;
  return row === undefined ? null : { continuedPayPct: row.continued_pay_pct, incapacityPct: row.incapacity_pct };
}

const pctOk = (v: unknown): boolean => v === undefined || v === null || (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 100);

export function setAbsenceDetail(ctx: WorkspaceContext, input: AbsenceDetailSetInput): Result {
  const capable = ctx.capabilities.assert('hr.manage');
  if (!capable.ok) return err('forbidden', { capability: 'hr.manage' });
  if (typeof input.absenceId !== 'string' || input.absenceId === '') return err('invalid_input', { field: 'absenceId' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey === '') return err('invalid_input', { field: 'idempotencyKey' });
  if (!pctOk(input.continuedPayPct)) return err('invalid_input', { field: 'continuedPayPct', reason: 'integer_0_to_100' });
  if (!pctOk(input.incapacityPct)) return err('invalid_input', { field: 'incapacityPct', reason: 'integer_0_to_100' });
  if (input.continuedPayPct === undefined && input.incapacityPct === undefined) return err('invalid_input', { field: 'continuedPayPct', reason: 'nothing_to_set' });
  if (getSetting<string>(ctx, 'payroll.absence_pay') !== 'on') return err('feature_off', { setting: 'payroll.absence_pay' });

  const absence = ctx.store.db
    .prepare('SELECT id FROM absence WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.absenceId) as { id: string } | undefined;
  if (absence === undefined) return err('not_found', { absenceId: input.absenceId });

  const scopedKey = JSON.stringify(['payroll_absence_detail_set', input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'payroll_absence_detail_set');
  if (replayed !== undefined) return replayed;

  const prior = absenceDetailOf(ctx, absence.id);
  const next: AbsenceDetail = {
    continuedPayPct: input.continuedPayPct === undefined ? (prior?.continuedPayPct ?? null) : input.continuedPayPct,
    incapacityPct: input.incapacityPct === undefined ? (prior?.incapacityPct ?? null) : input.incapacityPct,
  };
  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'payroll_absence_detail_set', () => {
    const id = ctx.ids.next('pad');
    const now = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO payroll_absence_detail (id, workspace_id, absence_id, continued_pay_pct, incapacity_pct, idempotency_key, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, absence.id, next.continuedPayPct, next.incapacityPct, input.idempotencyKey, ctx.actor, now);
    ctx.audit.record({ entityKind: 'absence', entityId: absence.id, action: 'payroll_absence_detail_set', actor: ctx.actor, at: now });
    return ok({ absenceId: absence.id, detailId: id, ...next });
  });
}

// --- Holiday balance (lo-abs-balance) -------------------------------------------------------------

export interface HolidayBalanceInput {
  year: number;
  employeeId?: string;
}

const DAY_MS = 86_400_000;
const toMs = (d: string): number => Date.parse(`${d}T00:00:00.000Z`);
const fromMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The public holidays of the workspace, or null when `hr.public_holidays` cannot be read. */
export function publicHolidaysOf(ctx: WorkspaceContext): ((day: string) => boolean) | null {
  return publicHolidays(getSetting<string>(ctx, 'hr.public_holidays_base'), getSetting<string>(ctx, 'hr.public_holidays'));
}
export const PUBLIC_HOLIDAYS_UNREADABLE = { setting: 'hr.public_holidays', reason: PUBLIC_HOLIDAY_FORMS };

/** Working days and hours of any day, also before the first version (`workingAt`). */
function workingFor(ctx: WorkspaceContext, employeeId: string, shares: readonly JobShare[], day: string): ProfileData {
  const said = wordsIn(ctx, versionsOf(ctx, employeeId));
  return workingFieldsOf(Object.fromEntries(WORKING_FIELDS.map((f) => [f, workingAt(said, f, shares, day)]))) as ProfileData;
}

/** The hours a week a person works on a day: the profile's, else by the share of a full-time job. */
export function weeklyHoursAt(ctx: WorkspaceContext, employeeId: string, shares: readonly JobShare[], day: string): number {
  return weeklyHoursOf(ctx, workingFor(ctx, employeeId, shares, day), shareOn(shares, day)).weeklyHours;
}

/**
 * The hours this person works on a weekday, for the hand-off: all of them away are ONE day, like the same day by date
 * (the job share is the person's own field, so it must not be in the days a second time). On a weekday the person does
 * not work: the hours of one of their whole days.
 */
export function weekdayHours(ctx: WorkspaceContext, employeeId: string, shares: readonly JobShare[], day: string): (weekday: number) => number {
  const data = workingFor(ctx, employeeId, shares, day);
  const pct = shareOn(shares, day);
  const week = parseWorkDays(data.workDays) ?? evenWeek(pct / 100);
  const hours = weeklyHoursOf(ctx, data, pct).weeklyHours / daysAWeek(week);
  return (weekday) => hours * (week[weekday]!.am + week[weekday]!.pm || 1);
}

/** The days between `from` and `to`, cut before each of `days`. */
export function cutAt(from: string, to: string, days: readonly (string | null)[]): { from: string; to: string }[] {
  const starts = [...new Set([from, ...days])].filter((d): d is string => d !== null && d >= from && d <= to).sort();
  return starts.map((start, i) => ({ from: start, to: starts[i + 1] === undefined ? to : fromMs(toMs(starts[i + 1] as string) - DAY_MS) }));
}

const round2 = (x: number): number => Math.round(x * 100) / 100;

/** Days of one year with one job share, and what a week of them is worth. */
interface Stretch {
  readonly from: string;
  readonly to: string;
  readonly week: WeekWorth;
  /** The hours of a day of that worth. */
  readonly dayHours: number;
}

/**
 * The year cut where the job share changes: a holiday is earned and taken in the days of its own time, so a new share leaves
 * the months before it alone. The working days and hours of `latestDay` count for all time with the share they were entered for,
 * when that is the share of that day; every other time reads its own (`workingAt`).
 */
function stretchesOf(ctx: WorkspaceContext, employeeId: string, shares: readonly JobShare[], latestDay: string, from: string, to: string): Stretch[] {
  const fullDays = getSetting<string>(ctx, 'hr.holiday_day_count') === 'full_days';
  const said = wordsIn(ctx, versionsOf(ctx, employeeId)).filter((w) => w.day <= to); // a later one says nothing about a year that is over
  const shareNow = shareOn(shares, latestDay);
  const latest = new Map(WORKING_FIELDS.map((f) => [f, wordOn(said, f, shares, latestDay)]));
  const byLatest = (f: WorkingField, day: string): boolean => {
    const w = latest.get(f);
    return shareOn(shares, day) === shareNow && (w === undefined || (w.share ?? shareOn(shares, w.day)) === shareNow || (!w.named && w.home === shareNow));
  };
  return cutAt(from, to, [...shareStarts(shares), ...said.filter((w) => !byLatest(w.field, w.from ?? w.day)).map((w) => w.from ?? w.day)]).map((s) => {
    const pct = shareOn(shares, s.from);
    const data = workingFieldsOf(Object.fromEntries(WORKING_FIELDS.map((f) => [f, byLatest(f, s.from) ? latest.get(f)?.value : workingAt(said, f, shares, s.from)]))) as ProfileData;
    const days = parseWorkDays(data.workDays) ?? evenWeek(pct / 100);
    const week = fullDays ? inFullDays(days) : days;
    return { ...s, week, dayHours: weeklyHoursOf(ctx, data, pct).weeklyHours / daysAWeek(week) };
  });
}

function balanceOf(ctx: WorkspaceContext, e: EmployeeLite, shares: readonly JobShare[], year: number, reveal: boolean, isHoliday: (day: string) => boolean, employed: readonly { readonly from: string; readonly to: string }[]): Record<string, unknown> {
  const yStart = `${year}-01-01`;
  const yEnd = `${year}-12-31`;
  const daysInYear = (toMs(yEnd) - toMs(yStart)) / DAY_MS + 1;
  const latestDay = yEnd > todayOf(ctx) ? todayOf(ctx) : yEnd;
  const shownDay = latestDay < yStart ? yStart : latestDay;
  const data = profileDataOn(ctx, e.id, latestDay) ?? {};
  const statutory = holidayWeeksOn(yEnd);
  const weeks = typeof data.holidayWeeks === 'number' ? data.holidayWeeks : getSetting<number>(ctx, 'statutory.holiday_weeks');
  const weeksYoung = Math.max(getSetting<number>(ctx, 'statutory.holiday_weeks_young'), weeks);

  // The right and the days taken are counted in the SAME days (`hr.holiday_day_count`): a week away is a week of the right.
  const stretches = stretchesOf(ctx, e.id, shares, latestDay, yStart, yEnd);
  let youngDays = 0;
  let lastYoung = '';
  let ageSplit: 'applied' | 'not_applicable' | 'restricted' | 'unknown' = 'not_applicable';
  const daysOf = (from: string, to: string): number => (to >= from ? (toMs(to) - toMs(from)) / DAY_MS + 1 : 0);
  if (employed.length > 0) {
    const birth = data.birthDate;
    if (typeof birth !== 'string') {
      ageSplit = 'unknown';
    } else if (!reveal) {
      ageSplit = 'restricted';
    } else {
      const birthday = addYearsMonths(birth, statutory.untilAge, 0);
      lastYoung = fromMs(toMs(birthday) - DAY_MS);
      youngDays = employed.reduce((n, j) => n + daysOf(j.from, lastYoung < j.to ? lastYoung : j.to), 0);
      ageSplit = youngDays > 0 ? 'applied' : 'not_applicable';
    }
  }
  let earned = 0;
  for (const s of stretches) {
    const perDay = (w: number): number => (w * daysAWeek(s.week)) / daysInYear;
    let young = 0;
    let all = 0;
    for (const j of employed) {
      const from = j.from > s.from ? j.from : s.from;
      const to = j.to < s.to ? j.to : s.to;
      all += daysOf(from, to);
      young += daysOf(from, lastYoung < to ? lastYoung : to);
    }
    earned += young * perDay(weeksYoung) + (all - young) * perDay(weeks);
  }
  const entitlement = round2(earned);

  const absences = ctx.store.db
    .prepare(
      `SELECT from_date, to_date, half_day, hours_milli FROM absence WHERE workspace_id = ? AND employee_id = ? AND kind = 'vacation' AND status = 'recorded'
         AND from_date <= ? AND to_date >= ?`,
    )
    .all(ctx.workspaceId, e.id, yEnd, yStart) as CountedAbsence[];
  const taken = round2(stretches.reduce((n, s) => n + absenceDays(absences, s.from, s.to, s.week, () => s.dayHours, isHoliday), 0));
  const carry = typeof data.holidayCarryoverDays === 'number' ? data.holidayCarryoverDays : 0;
  return {
    employeeId: e.id,
    firstName: e.first_name,
    lastName: e.last_name,
    year,
    employmentPct: shareOn(shares, shownDay),
    weeks,
    weeksYoung,
    daysAWeek: round2(daysAWeek((stretches.findLast((s) => s.from <= shownDay) as Stretch).week)),
    ageSplit,
    entitlementDays: entitlement,
    carryoverDays: carry,
    takenDays: taken,
    balanceDays: round2(entitlement + carry - taken),
  };
}

export function holidayBalance(ctx: WorkspaceContext, input: HolidayBalanceInput): Result {
  const capable = ctx.capabilities.assert('hr.read');
  if (!capable.ok) return err('forbidden', { capability: 'hr.read' });
  if (!Number.isInteger(input.year) || input.year < 1990 || input.year > 2100) return err('invalid_input', { field: 'year' });
  if (input.employeeId !== undefined && (typeof input.employeeId !== 'string' || input.employeeId === '')) return err('invalid_input', { field: 'employeeId' });
  const manage = holds(ctx, 'hr.manage');
  const reveal = holds(ctx, SENSITIVE_PROFILE_RIGHT);
  let rows = ctx.store.db
    .prepare(
      'SELECT id, first_name, last_name, ahv_nr, employment_pct, starts_on, ends_on, archived, actor_ref, contact_id FROM employee WHERE workspace_id = ? ORDER BY last_name, first_name, id',
    )
    .all(ctx.workspaceId) as EmployeeLite[];
  // Self-scope: without hr.manage only the caller's own linked person (E02's absence-list rule).
  if (!manage) rows = rows.filter((r) => r.actor_ref === ctx.actor || r.contact_id === ctx.actor);
  if (input.employeeId !== undefined) {
    rows = rows.filter((r) => r.id === input.employeeId);
    if (rows.length === 0) return err('not_found', { employeeId: input.employeeId });
  }
  const isHoliday = publicHolidaysOf(ctx);
  if (isHoliday === null) return err('invalid_setting', PUBLIC_HOLIDAYS_UNREADABLE);
  const yStart = `${input.year}-01-01`;
  const yEnd = `${input.year}-12-31`;
  // Whoever left and came back has the days of both employments.
  const states = employmentsOfAll(ctx);
  const shares = jobSharesOf(ctx, rows);
  const employed = rows.map((r) => ({ r, days: employedWithin(employmentsOrRecord(states.get(r.id), r), yStart, yEnd) })).filter((e) => e.days.length > 0);
  return ok({
    year: input.year,
    source: holidayWeeksOn(yEnd).source,
    balances: employed.map((e) => balanceOf(ctx, e.r, shares.get(e.r.id) as JobShare[], input.year, reveal, isHoliday, e.days)),
  });
}
