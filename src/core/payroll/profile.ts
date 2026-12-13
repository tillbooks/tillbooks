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

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { ahvCheckOf } from './ahv.js';
import { PROFILE_FIELDS, profileField, fieldProblem, isSensitiveField } from './profileFields.js';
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
  return ctx.store.db
    .prepare(
      'SELECT id, first_name, last_name, ahv_nr, employment_pct, starts_on, ends_on, archived, actor_ref, contact_id FROM employee WHERE workspace_id = ? AND id = ?',
    )
    .get(ctx.workspaceId, employeeId) as EmployeeLite | undefined;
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

/** The profile data in force on `day` (an empty object when none), for the export and the checklists. */
export function profileDataOn(ctx: WorkspaceContext, employeeId: string, day: string): ProfileData | null {
  const row = versionOn(ctx, employeeId, day);
  return row === undefined ? null : parseData(row);
}

/** The profile versions WRITTEN after `since` (an ISO timestamp), oldest first, for the mutation detail. */
export function profileVersionsWrittenSince(ctx: WorkspaceContext, employeeId: string, since: string): Array<{ validFrom: string; createdAt: string; data: ProfileData }> {
  const rows = ctx.store.db
    .prepare('SELECT * FROM payroll_profile WHERE workspace_id = ? AND employee_id = ? AND created_at > ? ORDER BY created_at, rowid')
    .all(ctx.workspaceId, employeeId, since) as ProfileRow[];
  return rows.map((r) => ({ validFrom: r.valid_from, createdAt: r.created_at, data: parseData(r) }));
}

/** The profile data as it was KNOWN at `at` (an ISO timestamp) for the day `day`: versions written up to then. */
export function profileDataKnownAt(ctx: WorkspaceContext, employeeId: string, day: string, at: string): ProfileData | null {
  const row = ctx.store.db
    .prepare(
      `SELECT * FROM payroll_profile WHERE workspace_id = ? AND employee_id = ? AND valid_from <= ? AND created_at <= ?
        ORDER BY valid_from DESC, created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, employeeId, day, at) as ProfileRow | undefined;
  return row === undefined ? null : parseData(row);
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
function weeklyHoursOf(ctx: WorkspaceContext, data: ProfileData, employmentPct: number): { weeklyHours: number; derived: boolean } {
  if (typeof data.weeklyHours === 'number') return { weeklyHours: data.weeklyHours, derived: false };
  const full = getSetting<number>(ctx, 'hr.full_time_hours');
  return { weeklyHours: Math.round(full * employmentPct) / 100, derived: true };
}

// --- Write ---------------------------------------------------------------------------------------

export interface PayrollProfileSetInput {
  employeeId: string;
  profile: Record<string, unknown>;
  validFrom?: string;
  idempotencyKey: string;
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
    if (def.sensitive && !holds(ctx, 'hr.sensitive')) return err('forbidden', { field: key, capability: 'hr.sensitive' });
    if (def.setting !== undefined && patch[key] !== null && getSetting<string>(ctx, def.setting) !== 'on') {
      return err('feature_off', { field: key, setting: def.setting });
    }
    const problem = fieldProblem(def, patch[key], knownCostCenter);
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
  const firstVersion = versionsOf(ctx, employee.id).length === 0;
  const next: ProfileData = { ...(base === undefined ? {} : parseData(base)) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete next[k];
    else next[k] = v;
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
  if (base !== undefined && base.valid_from === validFrom && base.data === text) {
    return ok({ employeeId: employee.id, unchanged: true, versionId: base.id, validFrom });
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'payroll_profile_set', () => {
    const id = ctx.ids.next('ppr');
    const now = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO payroll_profile (id, workspace_id, employee_id, valid_from, personnel_number, data, idempotency_key, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, employee.id, validFrom, typeof ordered.personnelNumber === 'string' ? ordered.personnelNumber : null, text, input.idempotencyKey, ctx.actor, now);
    ctx.audit.record({ entityKind: 'payroll_profile', entityId: employee.id, action: 'payroll_profile_set', actor: ctx.actor, at: now });
    return ok({
      employeeId: employee.id,
      versionId: id,
      validFrom,
      current: validFrom <= today,
      ...(assignedNumber ? { personnelNumberAssigned: ordered.personnelNumber } : {}),
      changedFields: Object.keys(patch),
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

  const reveal = input.includeSensitive === true && holds(ctx, 'hr.sensitive');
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
    profile: profileView(ctx, employee, parseData(row), reveal),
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

/** Monday-to-Friday days in `[from, to]` (inclusive). */
export function workingDaysBetween(from: string, to: string): number {
  if (from > to) return 0;
  let n = 0;
  for (let ms = toMs(from); ms <= toMs(to); ms += DAY_MS) {
    const wd = new Date(ms).getUTCDay();
    if (wd !== 0 && wd !== 6) n++;
  }
  return n;
}

const round2 = (x: number): number => Math.round(x * 100) / 100;

function balanceOf(ctx: WorkspaceContext, e: EmployeeLite, year: number, reveal: boolean): Record<string, unknown> {
  const yStart = `${year}-01-01`;
  const yEnd = `${year}-12-31`;
  const daysInYear = (toMs(yEnd) - toMs(yStart)) / DAY_MS + 1;
  const from = e.starts_on > yStart ? e.starts_on : yStart;
  const to = e.ends_on !== null && e.ends_on < yEnd ? e.ends_on : yEnd;
  const data = profileDataOn(ctx, e.id, yEnd > todayOf(ctx) ? todayOf(ctx) : yEnd) ?? {};
  const statutory = holidayWeeksOn(yEnd);
  const weeks = typeof data.holidayWeeks === 'number' ? data.holidayWeeks : getSetting<number>(ctx, 'statutory.holiday_weeks');
  const weeksYoung = Math.max(getSetting<number>(ctx, 'statutory.holiday_weeks_young'), weeks);

  let youngDays = 0;
  let adultDays = 0;
  let ageSplit: 'applied' | 'not_applicable' | 'restricted' | 'unknown' = 'not_applicable';
  if (from <= to) {
    const employedDays = (toMs(to) - toMs(from)) / DAY_MS + 1;
    const birth = data.birthDate;
    if (typeof birth !== 'string') {
      ageSplit = 'unknown';
      adultDays = employedDays;
    } else if (!reveal) {
      ageSplit = 'restricted';
      adultDays = employedDays;
    } else {
      const birthday = addYearsMonths(birth, statutory.untilAge, 0);
      const lastYoung = fromMs(toMs(birthday) - DAY_MS);
      const youngTo = lastYoung < to ? lastYoung : to;
      youngDays = youngTo >= from ? (toMs(youngTo) - toMs(from)) / DAY_MS + 1 : 0;
      adultDays = employedDays - youngDays;
      ageSplit = youngDays > 0 ? 'applied' : 'not_applicable';
    }
  }
  const perDay = (w: number): number => (w * 5 * e.employment_pct) / 100 / daysInYear;
  const entitlement = round2(youngDays * perDay(weeksYoung) + adultDays * perDay(weeks));

  const absences = ctx.store.db
    .prepare(
      `SELECT from_date, to_date FROM absence WHERE workspace_id = ? AND employee_id = ? AND kind = 'vacation' AND status = 'recorded'
         AND from_date <= ? AND to_date >= ?`,
    )
    .all(ctx.workspaceId, e.id, yEnd, yStart) as Array<{ from_date: string; to_date: string }>;
  let taken = 0;
  for (const a of absences) taken += workingDaysBetween(a.from_date > yStart ? a.from_date : yStart, a.to_date < yEnd ? a.to_date : yEnd);
  const carry = typeof data.holidayCarryoverDays === 'number' ? data.holidayCarryoverDays : 0;
  return {
    employeeId: e.id,
    firstName: e.first_name,
    lastName: e.last_name,
    year,
    employmentPct: e.employment_pct,
    weeks,
    weeksYoung,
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
  const reveal = holds(ctx, 'hr.sensitive');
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
  const yStart = `${input.year}-01-01`;
  const yEnd = `${input.year}-12-31`;
  const employed = rows.filter((r) => r.starts_on <= yEnd && (r.ends_on === null || r.ends_on >= yStart));
  return ok({
    year: input.year,
    source: holidayWeeksOn(yEnd).source,
    balances: employed.map((e) => balanceOf(ctx, e, input.year, reveal)),
  });
}
