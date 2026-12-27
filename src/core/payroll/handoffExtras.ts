/**
 * Q04, what the hand-off export adds to A34's employee record (the export half of `handoff.ts` calls this):
 *
 *  - lo-emp-export-fields (`payroll.export_fields=all`): the current payroll profile and the AHV check.
 *    Sensitive fields only when the export includes them (`hr.sensitive`, the same fact as AHV).
 *  - lo-emp-mutation-detail: per changed person, each changed field with its old and new value. The
 *    profile side comes from the versions (what was known at the previous export against what is known
 *    now); the E02 side from the previous export's own artifact (E02 overwrites, so the artifact that left
 *    the device is the record of the old value). A previous artifact this caller may not read gives
 *    `old: null` with `oldKnown: false`, never a guess.
 *  - lo-abs-export (`payroll.export_absences=on`): the month's recorded absences with the Q04 percentages.
 *  - lo-use-spesen-class (`payroll.export_spesen=on`): each person's approved, unpaid claims (the open 2260)
 *    by Lohnausweis Ziffer 13 class. Area 10's claims are read, never written.
 *
 * A read only: nothing here writes. §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { getFileContent } from '../files/index.js';
import { absenceDays, evenWeek } from './absenceDays.js';
import type { CountedAbsence } from './absenceDays.js';
import { ahvCheckOf } from './ahv.js';
import { PROFILE_FIELDS, isSensitiveField } from './profileFields.js';
import { profileDataOn, profileDataKnownAt, profileVersionsWrittenSince, withoutSensitive, absenceDetailOf, publicHolidaysOf, todayOf, weekdayHours, cutAt } from './profile.js';
import { WORKING_FIELDS, shareStarts } from './workingTime.js';
import { jobSharesOf } from '../hr/jobShares.js';
import type { JobShare } from '../hr/jobShares.js';
import { bookToday } from '../time/day.js';
import type { ProfileData } from './profile.js';

/** The E02 fields A34's record carries, compared for the mutation detail. */
const E02_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ['firstName', 'first_name'],
  ['lastName', 'last_name'],
  ['employmentPct', 'employment_pct'],
  ['startsOn', 'starts_on'],
  ['endsOn', 'ends_on'],
  ['archived', 'archived'],
  ['ahvNr', 'ahv_nr'],
];

/**
 * Lohnausweis Ziffer 13 (ESTV Wegleitung zum Lohnausweis): 13.1.1 effective travel, meal and overnight
 * expenses, 13.1.2 other effective expenses. E02's categories map onto them; flat allowances (13.2.x) are not
 * kept by E02 (lo-use-spesen-flat is parked).
 */
export const SPESEN_ZIFFER_BY_CATEGORY: Readonly<Record<string, '13.1.1' | '13.1.2'>> = {
  travel: '13.1.1',
  meals: '13.1.1',
  supplies: '13.1.2',
  it: '13.1.2',
  other: '13.1.2',
};

export interface EmployeeLike {
  id: string;
  first_name: string;
  last_name: string;
  ahv_nr: string | null;
  employment_pct: number;
  starts_on: string;
  ends_on: string | null;
  archived: number;
  updated_at: string;
}

export interface FieldChange {
  field: string;
  old: unknown;
  new: unknown;
  oldKnown?: false;
  validFrom?: string;
}

export interface ExportExtras {
  exportFields: 'all' | 'none';
  exportAbsences: boolean;
  exportSpesen: boolean;
  month: string;
  /** Employees whose profile changed since the previous export (beyond E02's own `updated_at`). */
  profileChanged: ReadonlySet<string>;
  /** Employees whose job share changed by itself since the previous export: a change entered earlier for a day that has come. */
  shareChanged: ReadonlySet<string>;
  recordExtra(e: EmployeeLike): Record<string, unknown>;
  changesOf(e: EmployeeLike): FieldChange[];
  absences: Array<Record<string, unknown>>;
  header: Record<string, unknown>;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** The previous artifact's employee records by id, or null when it cannot be read by this caller. */
function previousRecords(ctx: WorkspaceContext, artifactId: string, format: string): Map<string, Record<string, unknown>> | null {
  const res = getFileContent(ctx, { fileId: artifactId });
  if (!res.ok) return null;
  const text = Buffer.from(String((res as unknown as { contentBase64: string }).contentBase64), 'base64').toString('utf8');
  const out = new Map<string, Record<string, unknown>>();
  try {
    if (format === 'json') {
      const doc = JSON.parse(text) as { employees?: Array<Record<string, unknown>> };
      for (const r of doc.employees ?? []) if (typeof r.id === 'string') out.set(r.id, r);
      return out;
    }
    // CSV: the A34 layout (`#` comment lines, one header line, rows with a `section` column).
    const lines = text.split('\n').filter((l) => l.length > 0 && !l.startsWith('#'));
    const header = parseCsvLine(lines[0] ?? '');
    for (const line of lines.slice(1)) {
      const cells = parseCsvLine(line);
      const rec: Record<string, unknown> = {};
      header.forEach((h, i) => (rec[h] = cells[i] ?? ''));
      if (rec.section !== 'master' || typeof rec.id !== 'string') continue;
      const norm: Record<string, unknown> = {
        ...rec,
        employmentPct: Number(rec.employmentPct),
        endsOn: rec.endsOn === '' ? null : rec.endsOn,
        archived: rec.archived === 'true',
      };
      out.set(rec.id, norm);
    }
    return out;
  } catch {
    return null;
  }
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out;
}

export function buildExportExtras(
  ctx: WorkspaceContext,
  input: {
    employees: readonly EmployeeLike[];
    previous: { id: string; as_of: string; created_at: string; artifact_document_id: string; format: string } | null;
    sensitiveIncluded: boolean;
    month: string;
  },
): ExportExtras {
  const exportFields = getSetting<string>(ctx, 'payroll.export_fields') === 'none' ? 'none' : 'all';
  const exportAbsences = getSetting<string>(ctx, 'payroll.export_absences') === 'on';
  const exportSpesen = getSetting<string>(ctx, 'payroll.export_spesen') === 'on';
  const today = todayOf(ctx);
  const shown = (d: ProfileData | null): ProfileData => (d === null ? {} : input.sensitiveIncluded ? d : withoutSensitive(d));

  const profileChanged = new Set<string>();
  const prevAt = input.previous?.as_of ?? null;
  if (exportFields === 'all' && prevAt !== null) {
    for (const e of input.employees) if (profileVersionsWrittenSince(ctx, e.id, prevAt).length > 0) profileChanged.add(e.id);
  }

  const shares = jobSharesOf(ctx, input.employees);
  const shareChanged = new Set<string>();
  if (prevAt !== null) {
    const then = bookToday(ctx, prevAt);
    for (const [id, own] of shares) if (shareStarts(own).some((day) => day > then && day <= today)) shareChanged.add(id);
  }

  let prevRecords: Map<string, Record<string, unknown>> | null | undefined;
  const prevRecordOf = (id: string): Record<string, unknown> | null | undefined => {
    if (input.previous === null) return undefined;
    if (prevRecords === undefined) prevRecords = previousRecords(ctx, input.previous.artifact_document_id, input.previous.format);
    return prevRecords === null ? null : (prevRecords.get(id) ?? undefined);
  };

  // Spesen: approved (posted, unpaid) claims, the open 2260 per person.
  const spesenByEmployee = new Map<string, Record<string, number>>();
  if (exportSpesen) {
    const rows = ctx.store.db
      .prepare(
        `SELECT c.employee_id AS employee_id, l.category AS category, SUM(l.amount_base_minor) AS total
           FROM expense_claim c JOIN expense_line l ON l.claim_id = c.id AND l.workspace_id = c.workspace_id
          WHERE c.workspace_id = ? AND c.status = 'approved' AND l.lohnausweis_class IS NOT 'private'
          GROUP BY c.employee_id, l.category`,
      )
      .all(ctx.workspaceId) as Array<{ employee_id: string; category: string; total: number }>;
    for (const r of rows) {
      const ziffer = SPESEN_ZIFFER_BY_CATEGORY[r.category] ?? '13.1.2';
      const cur = spesenByEmployee.get(r.employee_id) ?? {};
      cur[ziffer] = (cur[ziffer] ?? 0) + r.total;
      spesenByEmployee.set(r.employee_id, cur);
    }
  }

  const absences: Array<Record<string, unknown>> = [];
  if (exportAbsences) {
    const isHoliday = publicHolidaysOf(ctx) ?? (() => false); // unreadable: refused before the file is built (handoff.ts)
    const from = `${input.month}-01`;
    const to = new Date(Date.UTC(Number(input.month.slice(0, 4)), Number(input.month.slice(5, 7)), 0)).toISOString().slice(0, 10);
    const rows = ctx.store.db
      .prepare(
        `SELECT id, employee_id, kind, from_date, to_date, half_day, hours_milli, open_end FROM absence
          WHERE workspace_id = ? AND status = 'recorded' AND from_date <= ? AND to_date >= ?
          ORDER BY employee_id, from_date, id`,
      )
      .all(ctx.workspaceId, to, from) as Array<CountedAbsence & { id: string; employee_id: string; kind: string; open_end: number }>;
    for (const a of rows) {
      const detail = absenceDetailOf(ctx, a.id);
      const own = shares.get(a.employee_id) as JobShare[];
      absences.push({
        absenceId: a.id,
        employeeId: a.employee_id,
        kind: a.kind,
        fromDate: a.from_date,
        toDate: a.open_end === 1 ? null : a.to_date,
        openEnd: a.open_end === 1,
        halfDay: a.half_day,
        hours: a.hours_milli === null ? null : a.hours_milli / 1000,
        // Days of a full job; the job share is the person's own field. Hours are their part of that day of the person.
        // A public holiday is no day of a holiday. Hours of a month with a new job share are parts of a day of their own time.
        workingDaysInMonth: Math.round(cutAt(from, to, shareStarts(own)).reduce((n, s) => n + absenceDays([a], s.from, s.to, evenWeek(1), weekdayHours(ctx, a.employee_id, own, s.to), a.kind === 'vacation' ? isHoliday : () => false), 0) * 100) / 100,
        continuedPayPct: detail?.continuedPayPct ?? null,
        incapacityPct: detail?.incapacityPct ?? null,
      });
    }
  }

  return {
    exportFields,
    exportAbsences,
    exportSpesen,
    month: input.month,
    profileChanged,
    shareChanged,
    absences,
    header: {
      exportFields,
      sensitiveIncluded: input.sensitiveIncluded,
      sensitiveNote: input.sensitiveIncluded
        ? 'Sensitive payroll fields included.'
        : 'Sensitive payroll fields omitted (hr.sensitive permission missing): birth date, sex, nationality, permit, civil status, children, source tax, cross-border.',
      ahvInvalidCount: input.employees.filter((e) => ahvCheckOf(e.ahv_nr) === 'invalid').length,
      ...(exportAbsences ? { absenceMonth: input.month, absenceCount: absences.length } : {}),
      ...(exportSpesen ? { spesenreglement: null, spesenNote: 'No Spesenreglement recorded (Lohnausweis Ziffer 15 left to the payroll provider).' } : {}),
    },
    recordExtra(e) {
      const extra: Record<string, unknown> = { ahvCheck: ahvCheckOf(e.ahv_nr) };
      if (exportFields === 'all') extra.payroll = shown(profileDataOn(ctx, e.id, today));
      if (exportSpesen) extra.spesenOpenMinor = spesenByEmployee.get(e.id) ?? {};
      return extra;
    },
    changesOf(e) {
      const changes: FieldChange[] = [];
      if (input.previous === null) return changes;
      // E02 side, from the previous artifact.
      const before = prevRecordOf(e.id);
      const nowRow = e as unknown as Record<string, unknown>;
      for (const [field, column] of E02_FIELDS) {
        if (field === 'ahvNr' && !input.sensitiveIncluded) continue;
        const now = column === 'archived' ? nowRow[column] === 1 : (nowRow[column] ?? null);
        if (before === null) {
          if (e.updated_at > (prevAt as string)) changes.push({ field, old: null, new: now, oldKnown: false });
          continue;
        }
        if (before === undefined) continue; // a person new since the previous export: the record itself is the news
        if (!(field in before)) continue; // the previous artifact did not carry it (AHV omitted then)
        if (!same(before[field], now)) changes.push({ field, old: before[field] ?? null, new: now });
      }
      // Profile side, from the versions (known then against known now, for today).
      if (exportFields === 'all') {
        const then = profileDataKnownAt(ctx, e.id, today, input.previous.created_at) ?? {};
        const now = profileDataOn(ctx, e.id, today) ?? {};
        for (const f of PROFILE_FIELDS) {
          if (same(then[f.key], now[f.key])) continue;
          if (isSensitiveField(f.key) && !input.sensitiveIncluded) {
            changes.push({ field: f.key, old: null, new: null, oldKnown: false });
            continue;
          }
          changes.push({ field: f.key, old: then[f.key] ?? null, new: now[f.key] ?? null });
        }
        // Versions dated in the future, written since the previous export: announced with their date.
        // Of several for one day the last one counts: what it put right is not announced.
        const ahead = profileVersionsWrittenSince(ctx, e.id, input.previous.as_of).filter((v) => v.validFrom > today);
        const speaks = (v: (typeof ahead)[number], key: string): boolean => !WORKING_FIELDS.some((k) => k === key) || v.says.includes(key);
        for (const v of ahead) {
          const prior = profileDataOn(ctx, e.id, today) ?? {};
          for (const f of PROFILE_FIELDS) {
            if (same(prior[f.key], v.data[f.key]) || ahead.findLast((x) => x.validFrom === v.validFrom && speaks(x, f.key)) !== v) continue;
            const hide = isSensitiveField(f.key) && !input.sensitiveIncluded;
            changes.push({ field: f.key, old: hide ? null : (prior[f.key] ?? null), new: hide ? null : (v.data[f.key] ?? null), validFrom: v.validFrom, ...(hide ? { oldKnown: false as const } : {}) });
          }
        }
      }
      return changes;
    },
  };
}
