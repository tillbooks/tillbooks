/**
 * Lohn L3: WHAT THE IN-HOUSE ENGINE READS ABOUT A PERSON IN THE BOOK (reads only, §H-TENANT): the employee, the birth date
 * and sex of the payroll profile with the reference age, and the wages the book holds as paid.
 */

import type { WorkspaceContext } from '../../context.js';
import { employmentsOfAll } from '../../hr/employments.js';
import type { Employment, EmploymentState } from '../../hr/employments.js';
import { getSetting } from '../../settings/settings.js';
import { jobSharesOf } from '../../hr/jobShares.js';
import { firstProfileData, profileDataOn, todayOf, weeklyHoursAt } from '../profile.js';
import { settledWages } from '../settledWages.js';
import { parseReferenceAgeOverride, referenceAgeFor } from '../statutory/referenceAge.js';
import type { ReferenceAge, Sex } from '../statutory/referenceAge.js';
import type { PaidWage } from './waiver.js';

export interface BookPerson {
  readonly id: string;
  readonly name: string;
  readonly startsOn: string;
  readonly endsOn: string | null;
  readonly archived: boolean;
}

interface EmployeeRow {
  id: string;
  first_name: string;
  last_name: string;
  starts_on: string;
  ends_on: string | null;
  archived: number;
}

const person = (r: EmployeeRow): BookPerson => ({ id: r.id, name: `${r.first_name} ${r.last_name}`.trim(), startsOn: r.starts_on, endsOn: r.ends_on, archived: r.archived === 1 });

export function bookPerson(ctx: WorkspaceContext, employeeId: unknown): BookPerson | undefined {
  if (typeof employeeId !== 'string' || employeeId.length === 0) return undefined;
  const row = ctx.store.db
    .prepare('SELECT id, first_name, last_name, starts_on, ends_on, archived FROM employee WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, employeeId) as EmployeeRow | undefined;
  return row === undefined ? undefined : person(row);
}

/** Everyone employed at any time from `day` on, by name. */
export function bookPeopleFrom(ctx: WorkspaceContext, day: string): BookPerson[] {
  const rows = ctx.store.db
    .prepare('SELECT id, first_name, last_name, starts_on, ends_on, archived FROM employee WHERE workspace_id = ? AND archived = 0 AND (ends_on IS NULL OR ends_on >= ?) ORDER BY last_name, first_name, id')
    .all(ctx.workspaceId, day) as EmployeeRow[];
  return rows.map(person);
}

/** A person with every employment the book knows of (`hr/employments.ts`). */
export interface EmployedPerson extends BookPerson {
  readonly state: EmploymentState;
}

/** Everyone of the company, archived people included, by name. */
export function bookPeople(ctx: WorkspaceContext): EmployedPerson[] {
  const rows = ctx.store.db
    .prepare('SELECT id, first_name, last_name, starts_on, ends_on, archived FROM employee WHERE workspace_id = ? ORDER BY last_name, first_name, id')
    .all(ctx.workspaceId) as EmployeeRow[];
  const states = employmentsOfAll(ctx);
  return rows.map((r) => ({ ...person(r), state: states.get(r.id)! }));
}

/** Archived without a last day: gone on a day nobody entered. */
export const goneWithoutDay = (p: BookPerson): boolean => p.archived && p.endsOn === null;

/** Every employment of a person, or null while somebody still has to say what their changed dates mean. */
export const employmentsOfPerson = (ctx: WorkspaceContext, employeeId: string): readonly Employment[] | null => bookPeople(ctx).find((p) => p.id === employeeId)?.state.employments ?? null;

/** The employments of a person; while it is open what a changed date means, those before the question and those that wait. */
export const spansOf = (p: EmployedPerson): readonly Employment[] => p.state.employments ?? [...p.state.known, ...p.state.waiting];

/**
 * Whether a person was employed on a day from `from` to `to`. Someone archived after they left still belongs to the months
 * they worked; somebody archived without a last day does not.
 */
export const employedBetween = (p: EmployedPerson, from: string, to: string): boolean => !goneWithoutDay(p) && spansOf(p).some((j) => j.startsOn <= to && (j.endsOn === null || j.endsOn >= from));

/** Whether a person was employed on a day up to `to`: they can be paid in its month, for work before it too. */
export const employedUpTo = (p: EmployedPerson, to: string): boolean => !goneWithoutDay(p) && spansOf(p).some((j) => j.startsOn <= to);

/** Find a person by AHV number, by the personnel number of the payroll profile or by id (archived people included). */
export function peopleByNumbers(ctx: WorkspaceContext): { byAhv: (nr: string) => BookPerson | undefined; byNumber: (nr: string) => BookPerson | undefined; byId: (id: string) => BookPerson | undefined } {
  const rows = ctx.store.db
    .prepare('SELECT id, first_name, last_name, starts_on, ends_on, archived, ahv_nr FROM employee WHERE workspace_id = ? ORDER BY id')
    .all(ctx.workspaceId) as (EmployeeRow & { ahv_nr: string | null })[];
  const digits = (nr: string): string => nr.replace(/\D/g, '');
  const ahv = new Map(rows.filter((r) => r.ahv_nr !== null).map((r) => [digits(r.ahv_nr!), person(r)]));
  const day = todayOf(ctx);
  const numbers = new Map<string, BookPerson>();
  for (const r of rows) {
    const nr = profileDataOn(ctx, r.id, day)?.personnelNumber;
    if (typeof nr === 'string' && nr !== '') numbers.set(nr, person(r));
  }
  const ids = new Map(rows.map((r) => [r.id, person(r)]));
  return { byAhv: (nr) => (digits(nr) === '' ? undefined : ahv.get(digits(nr))), byNumber: (nr) => numbers.get(nr), byId: (id) => ids.get(id) };
}

/** Whether the person's payout profile as it stands names a salary account. */
export function hasSalaryIban(ctx: WorkspaceContext, employeeId: string): boolean {
  const row = ctx.store.db
    .prepare('SELECT iban FROM payroll_payout_profiles WHERE workspace_id = ? AND employee_id = ? ORDER BY version DESC LIMIT 1')
    .get(ctx.workspaceId, employeeId) as { iban: string | null } | undefined;
  return row !== undefined && row.iban !== null && row.iban.length > 0;
}

/** The canton a person works in, and whether their source-tax code is still missing, on `day` (the payroll profile). */
export function taxFactsOn(ctx: WorkspaceContext, employeeId: string, day: string): { workCanton: string | null; qstCodeMissing: boolean } {
  // A profile first recorded after the day says more about it than nothing: the first one, not the one of today.
  const data = profileDataOn(ctx, employeeId, day) ?? firstProfileData(ctx, employeeId) ?? {};
  const permit = typeof data.permit === 'string' ? data.permit : null;
  const abroad = typeof data.nationality === 'string' && data.nationality !== 'CH';
  // A residence permit other than the Niederlassung (C), and no Swiss or C spouse on record: a code is expected.
  const expected = abroad && permit !== null && permit !== 'C' && data.spouseSwissOrC !== true;
  return { workCanton: typeof data.workCanton === 'string' ? data.workCanton : null, qstCodeMissing: expected && (data.sourceTax === undefined || data.sourceTax === null) };
}

/** The hours a week a person works on a day (`weeklyHoursAt`). */
export function weeklyHoursOn(ctx: WorkspaceContext, employeeId: string, day: string): number {
  const row = ctx.store.db.prepare('SELECT id, employment_pct FROM employee WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, employeeId) as { id: string; employment_pct: number } | undefined;
  const shares = row === undefined ? undefined : jobSharesOf(ctx, [row]).get(row.id);
  return weeklyHoursAt(ctx, employeeId, shares ?? [{ from: null, pct: 100 }], day);
}

/** The sex the profile states, or null. */
export function sexOf(ctx: WorkspaceContext, employeeId: string): Sex | null {
  const { sex } = profileDataOn(ctx, employeeId, todayOf(ctx)) ?? {};
  return sex === 'f' || sex === 'm' ? sex : null;
}

/** The last day a payroll record of `year` is kept (OR 958f; `hr.retention_years` after the end of its year). */
export const keptUntil = (ctx: WorkspaceContext, year: number): string => `${year + getSetting<number>(ctx, 'hr.retention_years')}-12-31`;

/** The birth date and the reference age from the payroll profile; null where the profile does not hold them. */
export function personAge(ctx: WorkspaceContext, employeeId: string): { birthDate: string | null; reference: ReferenceAge | null } {
  const data = profileDataOn(ctx, employeeId, todayOf(ctx)) ?? {};
  const birthDate = typeof data.birthDate === 'string' ? data.birthDate : null;
  if (birthDate === null || (data.sex !== 'f' && data.sex !== 'm')) return { birthDate, reference: null };
  const override = parseReferenceAgeOverride(getSetting<string>(ctx, 'statutory.reference_age'));
  return { birthDate, reference: referenceAgeFor(birthDate, data.sex, override === 'invalid' ? null : override) };
}

/**
 * The month (YYYY-MM) a person reaches the reference age; both possible ones where the profile does not say their sex, so a
 * month that is the same either way, or far off, asks nothing. Empty without a birth date.
 */
export function referenceMonthsOf(ctx: WorkspaceContext, employeeId: string): { birthDate: string | null; months: string[] } {
  const data = profileDataOn(ctx, employeeId, todayOf(ctx)) ?? {};
  const birthDate = typeof data.birthDate === 'string' ? data.birthDate : null;
  if (birthDate === null) return { birthDate, months: [] };
  const parsed = parseReferenceAgeOverride(getSetting<string>(ctx, 'statutory.reference_age'));
  const override = parsed === 'invalid' ? null : parsed;
  const sexes: readonly Sex[] = data.sex === 'f' || data.sex === 'm' ? [data.sex] : ['f', 'm'];
  return { birthDate, months: [...new Set(sexes.map((sex) => referenceAgeFor(birthDate, sex, override)?.month).filter((m): m is string => m !== undefined))] };
}

/**
 * The wages of a person the book holds as paid, by month and payment day: `settledWages`, whatever way each was settled
 * (R-L87). An in-house run writes the same tables (R-L38), so this reader stays the one source after the switch.
 */
export function paidWagesOf(ctx: WorkspaceContext, employeeId: string): PaidWage[] {
  return settledWages(ctx, { employeeId })
    .map((w) => ({ month: w.runMonth, paidOn: w.paidOn }))
    .sort((a, b) => (a.month === b.month ? a.paidOn.localeCompare(b.paidOn) : a.month.localeCompare(b.month)));
}
