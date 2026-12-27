/**
 * Lohn L3, US-Q04.31: WHAT HOLDS FOR A PERSON ON A DAY, for `payroll_person_pay_get`. `personPay.ts` writes the rows; this reads them.
 */

import type { WorkspaceContext } from '../../context.js';
import { err, ok } from '../../result.js';
import type { Result } from '../../result.js';
import { isCalendarDay } from '../../time/day.js';
import { todayOf } from '../profile.js';
import { bookPerson, employmentsOfPerson, personAge, referenceMonthsOf } from './bookFacts.js';
import { insurerRows, linksOn } from './insurers.js';
import { pensionDays } from './pensionDay.js';
import type { PensionDays } from './pensionDay.js';
import { answersOf, notified, personPayOn, personPayRows, SALARY_KINDS } from './personPay.js';
import type { PersonPayKind, PersonPayRow } from './personPay.js';
import { startedBy } from './personRules.js';
import { missingReferences, referenceWarning } from './references.js';
import { realmRead } from './realm.js';
import type { PayrollRealm } from './realm.js';
import { INHOUSE_TABLES } from './schema.js';
import { changeDays } from './socialFacts.js';
import { minorOf, statutoryIn } from './statutory.js';
import { standingOf } from './versions.js';
import { newestWagetype } from './wagetypes.js';

const TABLE = INHOUSE_TABLES.find((t) => t.name === 'person_pay')!;

/** `payroll_person_pay_get`: what holds for a person on a day, and with `history` every row. */
export function payrollPersonPayGet(ctx: WorkspaceContext, input: { employeeId: string; asOf?: string; history?: boolean }): Result {
  if (input.asOf !== undefined && (typeof input.asOf !== 'string' || !isCalendarDay(input.asOf))) return err('invalid_input', { field: 'asOf' });
  if (bookPerson(ctx, input.employeeId) === undefined) return err('not_found', { field: 'employeeId' });
  const day = input.asOf ?? todayOf(ctx);
  const salary = ctx.capabilities.assert('hr.sensitive').ok;
  return realmRead(ctx, (realm) => {
    const all = realm === null ? [] : personPayRows(realm, ctx.workspaceId, input.employeeId);
    const missing = standingOf(all).flatMap((r) => missingReferences(ctx, TABLE, realm?.tables.person_pay ?? '', r as unknown as Record<string, unknown>));
    const view = (r: PersonPayRow): Record<string, unknown> => {
      const gone = missing.filter((m) => m.rowId === r.id).map((m) => m.column);
      return { ...viewOf(r, salary), ...(gone.length === 0 ? {} : { referenceMissing: gone }) };
    };
    const one = (kind: PersonPayKind): Record<string, unknown> | null => {
      const row = personPayOn(all, kind, day)[0];
      return row === undefined ? null : view(row);
    };
    const bases = personPayOn(all, 'basis', day);
    const warnings: Record<string, unknown>[] = [];
    const gone = referenceWarning(missing);
    if (gone !== undefined) warnings.push(gone);
    const days = realm === null || !salary ? undefined : daysOfPerson(ctx, realm, all, input.employeeId, day);
    if (days !== undefined && planMissing(ctx, realm!, days, input.employeeId, day)) warnings.push({ code: 'plan_missing', reason: 'the yearly wage is above the BVG entry threshold and no plan is entered' });
    return ok({
      employeeId: input.employeeId,
      asOf: day,
      employments: bases.map(view),
      recurring: personPayOn(all, 'recurring', day).map(view),
      ahvWaiver: one('ahv_waiver'),
      smallWageRequest: one('small_wage'),
      apprentice: personPayOn(all, 'apprentice', day).map(view),
      familyMember: one('family_member'),
      otherJobs: one('other_jobs'),
      bvgPlan: one('bvg_plan'),
      // Under two funds at a time: all of them.
      ...(personPayOn(all, 'bvg_plan', day).length < 2 ? {} : { bvgPlans: personPayOn(all, 'bvg_plan', day).map(view) }),
      // The answers that this person needs no pension fund, of the year. How far one reaches tells about the wage and the funds.
      ...((list) => (list.length === 0 ? {} : { bvgNotInsured: list.map((r) => ({ ...view(r), ...(days === undefined ? {} : { reachesTo: days.reachOf(r) }) })) }))(answersOf(all).filter((r) => r.valid_from.slice(0, 4) === day.slice(0, 4))),
      insurers: (realm === null ? [] : linksOn(insurerRows(realm, ctx.workspaceId), input.employeeId, day)).map((l) => ({ insurerRowId: l.id, contractId: l.contract_id, code: l.code, validFrom: l.valid_from, validTo: l.valid_to })),
      ...(salary ? {} : { sensitiveRestricted: true }),
      ...(input.history === true ? { history: all.map(view) } : {}),
      ...(warnings.length === 0 ? {} : { warnings }),
    });
  });
}

/** The answer shape of one row; without `hr.sensitive` the salary is left out. */
function viewOf(r: PersonPayRow, salary: boolean): Record<string, unknown> {
  const base = { personPayId: r.id, kind: r.kind, validFrom: r.valid_from, validTo: r.valid_to, reason: salary || !(SALARY_KINDS.has(r.kind) || r.kind === 'bvg_not_insured') ? r.reason : null, replaces: r.replaces_id, withdrawn: r.withdrawn === 1, origin: r.origin, ...(r.carried_from === null ? {} : { carriedFrom: r.carried_from }), createdBy: r.created_by, createdAt: r.created_at };
  const refs = { costCenterId: r.cost_center_id, projectId: r.project_id, phaseId: r.phase_id };
  switch (r.kind) {
    case 'basis':
      return { ...base, employment: r.employment, basis: r.basis, amountMinor: salary ? r.amount_minor : null, wagetypeNumber: r.wagetype_number, ...refs };
    case 'recurring':
      return { ...base, employment: r.employment, itemId: r.item_id, direction: r.direction, label: salary ? r.label : null, amountMinor: salary ? r.amount_minor : null, wagetypeNumber: r.wagetype_number, accountNumber: r.account_number, ...refs };
    case 'ahv_waiver':
      return { ...base, value: r.flag === 1, declaredOn: r.declared_on, deadlineOn: r.deadline_on };
    case 'small_wage':
      return { ...base, value: r.flag === 1, declaredOn: r.declared_on };
    case 'apprentice':
      return { ...base, employment: r.employment, value: r.flag === 1 };
    case 'family_member':
      return { ...base, value: r.flag === 1 };
    case 'other_jobs':
      return { ...base, pct: r.pct };
    case 'bvg_not_insured':
      return { ...base, ground: salary ? r.ground : null };
    case 'bvg_plan':
      return { ...base, reason: salary || !notified(r) ? r.reason : null, plan: r.plan, contractId: r.contract_id, pct: r.pct, insuredYearMinor: salary ? r.insured_year_minor : null, employeeYearMinor: salary ? r.employee_year_minor : null, employerYearMinor: salary ? r.employer_year_minor : null };
  }
}

/** The days of a person as the runs of the year of `day` read them, or undefined where the book has no threshold for that year. */
function daysOfPerson(ctx: WorkspaceContext, realm: PayrollRealm, rows: readonly PersonPayRow[], employeeId: string, day: string): PensionDays | undefined {
  const threshold = statutoryIn(ctx, realm, { key: 'bvg.entry_threshold_year', year: Number(day.slice(0, 4)), asOf: day });
  if (threshold === undefined) return undefined;
  const { birthDate, months } = referenceMonthsOf(ctx, employeeId);
  const insurers = insurerRows(realm, ctx.workspaceId);
  return pensionDays({
    insurers,
    person: { id: employeeId, birthDate: birthDate ?? '', referenceMonth: months.length === 1 ? months[0]! : null, employments: employmentsOfPerson(ctx, employeeId) ?? [], rows },
    typeOf: (number) => newestWagetype(ctx, realm, number),
    threshold: () => minorOf(threshold.value!),
    changes: changeDays(ctx, insurers, employeeId),
  });
}

/** US-Q04.31: a person in the BVG age window whose fixed pay passes the entry threshold, and nothing says what holds for them: no fund, no «not insured», no answer. */
function planMissing(ctx: WorkspaceContext, realm: PayrollRealm, days: PensionDays, employeeId: string, day: string): boolean {
  const { stated, funds, problems } = days.plansOn(day);
  if (stated !== undefined || funds.size > 0 || problems.length > 0 || days.past(day) || !days.aboveOn(day)) return false;
  const year = Number(day.slice(0, 4));
  if (days.answered(year).some((a) => a.from <= day && day <= a.to)) return false;
  const { birthDate } = personAge(ctx, employeeId);
  if (birthDate === null) return true;
  const from = statutoryIn(ctx, realm, { key: 'person.bvg_risk_after_birthday', year, asOf: day });
  return from === undefined || startedBy(birthDate, Number(from.value), day.slice(0, 7));
}
