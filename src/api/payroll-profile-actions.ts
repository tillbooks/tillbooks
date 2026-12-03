/**
 * Q04 (D242), Lohnstammdaten und Übergabe: two writes and two reads, defined here and spread into `ACTIONS`
 * as ONE line (the `payrollActions` precedent), so parallel builders collide over a line, not a block.
 *
 * Both writes carry `idempotencyKey`, post nothing and are automatable (master data, no money path). The
 * helpers arrive as a parameter, so `registry.ts` imports this file and this file never imports it back.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { setPayrollProfile, getPayrollProfile, setAbsenceDetail, holidayBalance } from '../core/payroll/index.js';
import type { ActionKind } from './actionKind.js';

export interface PayrollProfileActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
}

function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

const OBJ = { type: 'object' } as const;

/** The Q04 verbs, in append order. */
export function payrollProfileActions(h: PayrollProfileActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;
  return [
    ctxAction(
      'payroll_profile_set',
      'write:correctable:internal',
      "Write a version of a person's payroll profile (Q04 Lohnstammdaten; E02's employee row is not touched). profile is a patch over the version in force on validFrom (default today); a field set to null is cleared. Fields: personnelNumber, birthDate, sex (f|m), nationality (ISO alpha-2), permit (B|C|F|G|L|N|S|Ci), civilStatus (ledig|verheiratet|eingetragen|geschieden|getrennt|verwitwet|dissolved), residenceCanton, residenceMunicipality, workCanton, workplace, weeklyHours, holidayWeeks (4-10), holidayCarryoverDays; behind settings that are off by default: children [{firstName, birthDate, inEducation?}] (hr.children), exitReason and lastWorkingDay (hr.exit_reason), costCenterSplit [{costCenter, pct}] summing to 100 (hr.cost_center_split), sourceTax {canton, tariffCode like A0N} and spouseSwissOrC (payroll.source_tax), crossBorder {residenceCountry, certificateOfResidence} (payroll.cross_border); a field whose setting is off is feature_off naming it. Requires hr.manage; birth date, sex, nationality, permit, civil status, children, source tax and cross-border also require hr.sensitive (forbidden otherwise, nothing written). Append-only: each write is a new version, the past stays readable. Under hr.dated_changes=off (default) a validFrom other than today is invalid_input. Under hr.personnel_number=auto (default) the first version gets the next free number; a number another person carries is personnel_number_taken. An unchanged patch answers unchanged:true. Posts nothing. Idempotent on idempotencyKey.",
      ctxSchema({ employeeId: STR, profile: OBJ, validFrom: STR, idempotencyKey: STR }, ['employeeId', 'profile', 'idempotencyKey']),
      (ctx, input) => setPayrollProfile(ctx, as(input)),
    ),
    ctxAction(
      'payroll_profile_get',
      'read',
      "Read a person's payroll profile in force on asOf (default today): the fields, weeklyHours (stored, or hr.full_time_hours times the Pensum with weeklyHoursDerived:true), nbuBelow8Hours, ahvCheck of E02's AHV number (valid|invalid|missing), archived, nextChangeOn (a future-dated version) and, with history:true, every version newest first. Sensitive fields and the referenceAge {years, months, date, month, source} (AHV 21 table, overridable by statutory.reference_age) come back only with includeSensitive:true AND hr.sensitive, else sensitiveRestricted:true. No profile yet reads profile:null. Requires hr.read; without hr.manage only the caller's own linked person.",
      ctxSchema({ employeeId: STR, asOf: STR, history: BOOL, includeSensitive: BOOL }, ['employeeId']),
      (ctx, input) => getPayrollProfile(ctx, as(input)),
    ),
    ctxAction(
      'payroll_absence_detail_set',
      'write:correctable:internal',
      'Record the payroll side of an E02 absence (Q04 lo-abs-payroll): continuedPayPct and incapacityPct, integers 0 to 100 (null clears; an omitted one keeps its value). Appended as a new row per write, the newest counts, the absence itself is not touched. Off by default: under payroll.absence_pay=off the call is feature_off. Requires hr.manage. The hand-off export lists the values with the absence. Posts nothing. Idempotent on idempotencyKey.',
      ctxSchema({ absenceId: STR, continuedPayPct: INT, incapacityPct: INT, idempotencyKey: STR }, ['absenceId', 'idempotencyKey']),
      (ctx, input) => setAbsenceDetail(ctx, as(input)),
    ),
    ctxAction(
      'holiday_balance',
      'read',
      "The holiday balance of each person employed in year (Q04 lo-abs-balance): entitlementDays = weeks x 5 x Pensum / 100, pro rata over the days employed, the days before the 20th birthday at the young rate (OR 329a; statutory.holiday_weeks default 4 and statutory.holiday_weeks_young default 5; a profile's holidayWeeks overrides the weeks), plus carryoverDays from the profile, minus takenDays (Monday to Friday of the recorded vacation absences in the year) = balanceDays. ageSplit says whether the birth date split applied (applied, not_applicable, unknown without a birth date, restricted without hr.sensitive). employeeId narrows to one person. Requires hr.read; without hr.manage only the caller's own linked person.",
      ctxSchema({ year: INT, employeeId: STR }, ['year']),
      (ctx, input) => holidayBalance(ctx, as(input)),
    ),
  ];
}
