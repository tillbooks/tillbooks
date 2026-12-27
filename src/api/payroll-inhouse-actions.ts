/**
 * Q04 (D282, slice L2), Lohn im eigenen Programm: the wage-type catalogue (US-Q04.23 to .25, .27, Q03 US-Q03.4) and
 * the statutory table (US-Q04.26, .44); slice L3: person pay, insurers and the year opening (US-Q04.30 to .35, .42);
 * slice L4: the run from draft to release and its correction (US-Q04.36 to .39), the imported year values (US-Q05.9).
 * Defined here and spread into `ACTIONS` as ONE
 * line through `shadowRealm`, so every one carries `realm: 'shadow'`: under `payroll.mode = handoff` they read and
 * write the workspace's shadow payroll file and never the book (`src/core/payroll/inhouse/realm.ts`).
 *
 * The writes post nothing, are keyed on `idempotencyKey` (their replays live in the shadow file) and are for a person
 * only: a governed seat is refused `person_only` before the dial. The helpers arrive as a parameter, so `registry.ts`
 * imports this file and this file never imports it back.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import type { ActionKind } from './actionKind.js';
import { markShadowRealmVerb } from '../core/agent/trace.js';
import { listPayrollWagetypes, payrollWagetypeRetire, payrollWagetypeSet } from '../core/payroll/inhouse/wagetypes.js';
import { keyedRealmCall } from '../core/payroll/inhouse/realm.js';
import { listPayrollStatutory, payrollStatutorySet } from '../core/payroll/inhouse/statutory.js';
import { listPayrollInsurers, payrollInsurerSet } from '../core/payroll/inhouse/insurers.js';
import { payrollPersonPaySet } from '../core/payroll/inhouse/personPay.js';
import { payrollPersonPayGet } from '../core/payroll/inhouse/personPayRead.js';
import { payrollYearOpen } from '../core/payroll/inhouse/yearOpen.js';
import { INSURER_RATES, RUN_BUY_INS, RUN_ENTRIES, WAGETYPE_FLAGS } from './nested-schemas.js';
import { listPayrollRuns, payrollRunCalculate, payrollRunCorrect, payrollRunCreate, payrollRunDiscard, payrollRunGet, payrollRunRelease, payrollRunReview } from '../core/payroll/inhouse/runs.js';
import { payrollRunPost, payrollRunReverse } from '../core/payroll/inhouse/runJournal.js';
import { payrollRunPay } from '../core/payroll/inhouse/runPay.js';
import { listPayrollYtd, payrollYtdImport } from '../core/payroll/inhouse/ytd.js';
import { payrollYearChoicesGet, payrollYearChoicesSet } from '../core/payroll/inhouse/yearChoices.js';

export interface PayrollInhouseActionHelpers {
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

const NULLABLE_STR = { type: ['string', 'null'] } as const;
const INT_N = { type: ['integer', 'null'] } as const;
/** Two maps whose keys the reader judges by name: a column's header, a control sum. */
const MAP = { type: 'object' } as const;
const IDS = { type: 'array', items: { type: 'string' } } as const;

/**
 * Mark every action of this module `realm: 'shadow'` and register it with the trace, so its call rows keep field names
 * only. The one way an ActionDef gets the flag.
 */
function shadowRealm(defs: ActionDef[]): readonly ActionDef[] {
  for (const def of defs) {
    def.realm = 'shadow';
    markShadowRealmVerb(def.name);
  }
  return defs;
}

/** The verbs of L2 to L4, in append order. */
export function payrollInhouseActions(h: PayrollInhouseActionHelpers): readonly ActionDef[] {
  const { ctxSchema, STR, INT, BOOL } = h;
  /** Every write answers a spent key first (`keyedRealmCall`), where the registry claims a book verb's arguments. */
  const ctxAction: PayrollInhouseActionHelpers['ctxAction'] = (name, kind, summary, schema, call) =>
    h.ctxAction(name, kind, summary, schema, kind === 'read' ? call : (ctx, input) => keyedRealmCall(ctx, name, input, () => call(ctx, input)));
  return shadowRealm([
    ctxAction(
      'payroll_wagetype_set',
      'write:correctable:internal',
      "Write a version of a wage type in the payroll computed in TILL (under payroll.mode=handoff: the workspace's own trial payroll file, never the book). The first such write creates the shipped catalogue once. number names the type (3 to 5 digits, fixed once used); a change opens a new version, the past stays readable; an unchanged write answers unchanged:true. create:true adds a new number (refused custom_wagetypes_off while payroll.custom_wagetypes is off, wagetype_number_taken when it exists; needs name and accountNumber). Fields: name, kind (cash|in_kind|flat_allowance; flat_allowance refused flat_allowances_off while payroll.flat_allowances is off), flags {ahv, alv, uvg, fak, ktg, qst} booleans, bvg ('all', 'none' or a list of BVG contract ids), laZiffer (Lohnausweis Ziffer like 1, 2.2, 13.2.3), qstCategory (HE|ME|NO|SF, else qst_code_unknown; Ziffer 6 takes HE), runKind, inKindRule (car|board_lodging), accountNumber (account_unmapped when the chart lacks it), costCenterId, projectId, phaseId (reference_other_workspace or not_found), reason. Refused wagetype_retired for a retired type unless reactivate:true takes it back into use, payroll_mode_off when payroll is off. Requires hr.payroll; a person only (an agent is refused person_only). Posts nothing. Idempotent on idempotencyKey.",
      ctxSchema(
        {
          number: STR, create: BOOL, name: STR, kind: STR, flags: WAGETYPE_FLAGS, bvg: { type: ['string', 'array'] }, laZiffer: NULLABLE_STR, qstCategory: NULLABLE_STR, runKind: NULLABLE_STR,
          inKindRule: NULLABLE_STR, accountNumber: STR, costCenterId: NULLABLE_STR, projectId: NULLABLE_STR, phaseId: NULLABLE_STR, reason: STR, reactivate: BOOL, idempotencyKey: STR,
        },
        ['number', 'idempotencyKey'],
      ),
      (ctx, input) => payrollWagetypeSet(ctx, as(input)),
    ),
    ctxAction(
      'payroll_wagetype_retire',
      'write:correctable:internal',
      'Retire a wage type of the payroll computed in TILL: a new version marked retired with its reason; nothing is deleted and the type stays readable (list_payroll_wagetypes with includeRetired). A retired type answers unchanged:true. Refused wagetype_unknown for a number the catalogue does not hold. Requires hr.payroll; a person only. Posts nothing. Idempotent on idempotencyKey.',
      ctxSchema({ number: STR, reason: STR, idempotencyKey: STR }, ['number', 'reason', 'idempotencyKey']),
      (ctx, input) => payrollWagetypeRetire(ctx, as(input)),
    ),
    ctxAction(
      'list_payroll_wagetypes',
      'read',
      "List the wage types of the payroll computed in TILL (under handoff the workspace's trial payroll file): the newest version of each, by number, with flags, BVG, Lohnausweis Ziffer, QST category, account and references; includeRetired adds retired types, history:true every version, number one type. Flat allowances are listed only while payroll.flat_allowances is on. Before the first set-up write the catalogue is empty (seeded:false) and nothing is created. A reference whose book row is gone is named in referenceMissing and the warning reference_missing. Requires hr.payroll.",
      ctxSchema({ includeRetired: BOOL, history: BOOL, number: STR }),
      (ctx, input) => listPayrollWagetypes(ctx, as(input)),
    ),
    ctxAction(
      'payroll_statutory_set',
      'write:correctable:internal',
      "Override one value of the shipped statutory payroll table (statutory.payroll_values) for the payroll computed in TILL: key (a key of the shipped table, see list_payroll_statutory), year, value (a decimal), note (required: what the book relies on), validFrom (a day of that year, default 1 January; the newest validFrom on or before the day asked wins), canton (two letters, optional), source (a URL, optional), fileId (an E00 file, optional; reference_other_workspace or not_found). Append-only: an override is a new row, the shipped value stays visible beside it. Under handoff it lands in the workspace's trial payroll file, never the book. Requires hr.manage; a person only (an agent is refused person_only). Posts nothing. Idempotent on idempotencyKey.",
      ctxSchema(
        { key: STR, year: INT, value: STR, note: STR, validFrom: STR, canton: NULLABLE_STR, source: NULLABLE_STR, fileId: NULLABLE_STR, idempotencyKey: STR },
        ['key', 'year', 'value', 'note', 'idempotencyKey'],
      ),
      (ctx, input) => payrollStatutorySet(ctx, as(input)),
    ),
    ctxAction(
      'list_payroll_statutory',
      'read',
      'List the statutory payroll values (AHV/IV/EO, ALV, BVG thresholds, in-kind rates) per key and year: the value in force on asOf (default 31 December of its year), its origin (shipped or override), the shipped value with its official source, Stand, tag (VERIFIED, PARTIAL) and fetch date, and every override with its note. A year the table does not hold answers missing {code: statutory_value_missing}. Requires hr.payroll.',
      ctxSchema({ year: INT, key: STR, asOf: STR }),
      (ctx, input) => listPayrollStatutory(ctx, as(input)),
    ),
    ctxAction(
      'payroll_person_pay_set',
      'write:correctable:internal',
      "Write one dated statement about a person's pay in the payroll computed in TILL (under payroll.mode=handoff: the workspace's own trial payroll file, never the book, never the payroll profile). kind: basis (basis monthly|hourly, amountMinor, wagetypeNumber default 1000 or 1100, employment 1 to 9 default 1; more than one needs payroll.multiple_employments, else multiple_employments_off; two monthly bases at once are person_pay_overlap); recurring (direction addition|deduction, label, amountMinor per month, wagetypeNumber and/or accountNumber, itemId for a new version of the same item; runs until validTo); ahv_waiver (value, declaredOn; from when it holds follows from the wages paid and payroll.freibetrag_waiver_deadline: a late one holds from 1 January of the next year with the warning waiver_next_year; firstWagePaidOn states a payment the book does not hold; needs birth date and sex in the profile, else birth_date_missing); small_wage (value, declaredOn: contributions from the first franc from the month after the last paid one, answered with paidMonthsFree; lastPaidMonth states it); apprentice, family_member (value, validFrom, validTo); other_jobs (pct 0 to 100 worked elsewhere); bvg_not_insured (a person's answer that somebody above the threshold needs no pension fund: validFrom, a day of employment, optional validTo, ground fixed_term for three months of employment at most, or exempt for another ground of BVV 2 Art. 1j; it ends the question and bvg_plan_missing from its first day to the first of validTo, the end of the year, the last day before a fund insures the person, the end of the employment, or the end of the three months; it changes no fund and no contribution; the days to answer stand on the flag); bvg_plan (the pension fund: plan as the fund names it, several with a comma, 0 no fund: without contractId anywhere, with contractId ended with that fund alone; it is never an answer to the question who must be insured (bvg_not_insured is); an entry over months a released run took pension contributions for is taken, and the next run settles them (earlier_months_settled, bvg_given_back); contractId; of a year, as the fund notified them: employeeYearMinor with employerYearMinor, or insuredYearMinor; a twelfth a month; pct: the level of employment, for a contract whose deduction is pro_rata; a new notice is a new row; a second fund at the same time answers bvg_second_contract). Refs: costCenterId, projectId, phaseId (reference_other_workspace or not_found). Rows are never changed: replaces names the row a correction or an end (validTo) follows, withdraw:true takes it back (reason: an optional note). preview:true answers and writes nothing. Requires hr.payroll, and hr.sensitive for basis, recurring and the amounts of bvg_plan; a person only (an agent is refused person_only). The answer repeats no amount. Posts nothing. Idempotent on idempotencyKey.",
      ctxSchema(
        {
          employeeId: STR, kind: STR, employment: INT, itemId: STR, validFrom: STR, validTo: NULLABLE_STR, basis: STR, amountMinor: INT, direction: STR, label: NULLABLE_STR, wagetypeNumber: NULLABLE_STR,
          accountNumber: NULLABLE_STR, costCenterId: NULLABLE_STR, projectId: NULLABLE_STR, phaseId: NULLABLE_STR, value: BOOL, pct: STR, plan: STR, ground: STR, contractId: NULLABLE_STR, insuredYearMinor: INT_N, employeeYearMinor: INT_N, employerYearMinor: INT_N, declaredOn: STR,
          firstWagePaidOn: STR, lastPaidMonth: STR, replaces: STR, withdraw: BOOL, reason: STR, preview: BOOL, idempotencyKey: STR,
        },
        ['employeeId', 'idempotencyKey'],
      ),
      (ctx, input) => payrollPersonPaySet(ctx, as(input)),
    ),
    ctxAction(
      'payroll_person_pay_get',
      'read',
      "Read what holds for a person on asOf (default today) in the payroll computed in TILL: employments (pay bases), recurring items, the AHV waiver, the small-wage request, apprentice and family member, other jobs, BVG plan, insurer links and the year's answers that the person needs no pension fund (bvgNotInsured, reachesTo: the last day each answers, null for none); history:true adds every row. Without hr.sensitive the amounts, labels and grounds are null, reachesTo is left out and sensitiveRestricted is true. Warnings: plan_missing (yearly pay above the BVG entry threshold and neither a plan nor an answer), reference_missing (a book row a pay row names is gone). Requires hr.payroll.",
      ctxSchema({ employeeId: STR, asOf: STR, history: BOOL }, ['employeeId']),
      (ctx, input) => payrollPersonPayGet(ctx, as(input)),
    ),
    ctxAction(
      'payroll_insurer_set',
      'write:correctable:internal',
      "Write an insurer row in the payroll computed in TILL (under payroll.mode=handoff: the workspace's own trial payroll file, never the book). record: contract (kind ausgleichskasse|fak|uvg|uvgz|ktg|bvg, name, contractNumber, validFrom, validTo; contractId adds a dated version of a known contract), rates (contractId, year, rates: a list of lines {part, code, canton, sex, ageFrom, ageTo, employeePct, employerPct, employeeMinor, employerMinor, floorMinor, ceilingMinor}, percent values as decimal strings, the values of the policy: TILL ships none; bvg: parts total|saving|risk|admin, percent of the insured wage or amounts of a year, and a line {part coordination, basis fixed|pro_rata|none} for how TILL works out an insured wage the fund did not notify), link (contractId, employeeId, code, validFrom, validTo: the person's code; a pension plan goes to payroll_person_pay_set, kind bvg_plan; UVG: the part of the firm as a letter if the insurer names parts, then 0 not insured, 1 both accidents, 2 both and the company pays all, 3 only at work, under 8 hours a week; UVGZ and KTG: the insurer's codes, several with a comma). Rows are never changed: replaces names the row a correction or an end (validTo) follows, withdraw:true takes it back (reason: an optional note). Refused insurer_unknown, insurer_overlap (name the row in replaces), insurer_in_use, row_already_replaced. Requires hr.payroll; a person only (an agent is refused person_only). Posts nothing. Idempotent on idempotencyKey.",
      ctxSchema(
        {
          record: STR, contractId: STR, kind: STR, name: STR, contractNumber: NULLABLE_STR, employeeId: STR, code: NULLABLE_STR, year: INT, rates: INSURER_RATES, validFrom: STR,
          validTo: NULLABLE_STR, replaces: STR, withdraw: BOOL, reason: STR, idempotencyKey: STR,
        },
        ['record', 'idempotencyKey'],
      ),
      (ctx, input) => payrollInsurerSet(ctx, as(input)),
    ),
    ctxAction(
      'list_payroll_insurers',
      'read',
      'List the insurer contracts of the payroll computed in TILL in force on asOf (default today) with the rates of that year (null when none are entered) and the people linked with their codes; insurerMissing names the kinds without a contract; history:true adds every row. Requires hr.payroll.',
      ctxSchema({ asOf: STR, contractId: STR, history: BOOL }),
      (ctx, input) => listPayrollInsurers(ctx, as(input)),
    ),
    ctxAction(
      'payroll_year_open',
      'write:correctable:internal',
      "Open a payroll year in the payroll computed in TILL. Without confirm it lists the statutory values and insurer rates of year beside the year before, what is missing (statutory_value_missing, insurer_rates_missing), sourcesToCheck (the official texts whose version read is older than the year: look for a newer one) and how many AHV waivers go on, and writes nothing. confirm:true stores the values as they stand and carries each active waiver over as a row of its own (never a payroll profile version); a value that changes later needs a new confirm, and one that is missing stays missing until payroll_statutory_set or payroll_insurer_set enters it. A second confirm with nothing new answers unchanged:true. With payroll.freibetrag_reminder on, askAboutFreibetrag names the people past the reference age. Under handoff it writes the workspace's trial payroll file, never the book. Requires hr.payroll; a person only (an agent is refused person_only). Posts nothing. Idempotent on idempotencyKey.",
      ctxSchema({ year: INT, confirm: BOOL, idempotencyKey: STR }, ['year', 'idempotencyKey']),
      (ctx, input) => payrollYearOpen(ctx, as(input)),
    ),
    ctxAction(
      'payroll_run_create',
      'write:correctable:internal',
      "Begin a payroll run computed in TILL as a draft for month (YYYY-MM), kind regular (under payroll.mode=handoff: a trial in the workspace's own payroll file, never the book; it cannot be released). Months are independent: January opens while December is still open. entries: one-off lines [{employeeId, employment, wagetypeNumber, amountMinor, label, workFrom, workTo, workYear}] on top of each person's pay (workFrom, workTo: the months YYYY-MM a payment was earned in, when not this month; workYear {requestedOn, beforeInsuredEvent, contributionsMinor, officeReference}: charge it by its work year, else refused sonderregelung_not_applicable); leaveOut: employee ids; buyIns [{employeeId, contractId, amountMinor}]: a buy-in into the pension fund taken from this month's wage. reopenRunId takes a released run back (reason: an optional note) while it is neither posted nor paid: the new run replaces it and its corrections (reopensCorrections), nothing is deleted. Computes nothing yet (payroll_run_calculate). Refused run_draft_exists (one open draft a month; an open correction first), run_month_released, run_already_posted, run_already_paid, invalid_kind (payroll_run_correct makes a correction), payroll_mode_off, person_only for an agent. Needs hr.payroll.",
      ctxSchema({ month: STR, kind: STR, entries: RUN_ENTRIES, leaveOut: IDS, buyIns: RUN_BUY_INS, reopenRunId: STR, reason: STR, idempotencyKey: STR }, ['month', 'idempotencyKey']),
      (ctx, input) => payrollRunCreate(ctx, as(input)),
    ),
    ctxAction(
      'payroll_run_calculate',
      'write:correctable:internal',
      "Compute the draft draftId of a payroll run in TILL, again after any change: every person employed in the month with their pay in force per day, a part month by payroll.prorata_basis, computed lines rounded once by payroll.rounding. entries, leaveOut and buyIns, when given, replace those of the draft. Each calculation is a new version of the draft; the same inputs answer unchanged:true. Answers lines, sums (gross, net to pay, employer cost on top, to insurers and tax) and flags. AHV/IV/EO, ALV, the family fund, UVG, UVGZ, KTG and BVG are computed over the calendar year from the statutory table, the insurer rates and what the pension fund notified; withholding tax is not taken yet (flag deductions_incomplete). What the book does not hold is a flag with blocksRelease (birth_date_missing, ytd_missing, insurer_rates_missing, uvg_code_missing with the code the weekly hours point to, bvg_plan_missing, and others) and that person has no contribution line. Hourly pay counts 0 until hours can be entered (hours_missing). A line whose account or cost centre is gone counts 0 (reference_missing). expectedVersion: the version you read; if the draft moved on since, run_changed and nothing is written. Posts and pays nothing. Refused no_rows (nobody has pay; pensionToAsk names whose pension question is open), run_not_draft, wagetype_unknown, wagetype_retired, payroll_mode_off, person_only for an agent. Needs hr.payroll and hr.sensitive.",
      ctxSchema({ draftId: STR, expectedVersion: INT, entries: RUN_ENTRIES, leaveOut: IDS, buyIns: RUN_BUY_INS, idempotencyKey: STR }, ['draftId', 'idempotencyKey']),
      (ctx, input) => payrollRunCalculate(ctx, as(input)),
    ),
    ctxAction(
      'payroll_run_review',
      'write:correctable:internal',
      "Review the calculation of a payroll draft in TILL and mark exactly that version as reviewed; any later calculation asks for a new review. expectedVersion: the version you read; if the draft moved on since, run_changed and nothing is written. Answers the three sums and flags, which only warn: run_inputs_changed, person_pay_missing, entry_not_employed (a one-off line of someone who, since it was entered, was not employed up to the month: it is in no wage), hours_missing, net_variance_high (payroll.review_threshold_pct against the month before), missing_iban, qst_code_missing, exit_without_final_run, min_wage_below (payroll.min_wage_check=warn, against the cantonal value you entered), wagetype_retired, wagetype_account_missing, ytd_overlaps_run (the imported year values already hold this month), reference_missing, deductions_incomplete, insurer_missing (no contract of that kind), catchup_shortfall and negative_net (the deductions are more than the wage: amountMinor), earlier_months_settled (this run also settles contributions of these other months of the year; each such line names its month), bvg_given_back (the pension contributions of these released months go back, from payroll.bvg_given_back_percent of the person's or the company's part; the release asks for a confirmation unless payroll.bvg_given_back=show), paid_without_employment (a wage in a month without a day of employment), nbu_late (a premium for accidents outside work the company pays, too late for the person's wage), uvg_code_check (code against weekly hours), insured_year_from_import (a limit is reached and the months of the earlier program count towards it with their AHV wage), wage_before_employment (other months still hold a wage from before the first day: correct them too), last_year_not_settled (contributions of these people for last year would differ by now: correct that December). A flag with blocksRelease true must be solved, or the person left out, before the release. Refused run_not_calculated, run_not_draft, payroll_mode_off, person_only for an agent. Needs hr.payroll and hr.sensitive.",
      ctxSchema({ draftId: STR, expectedVersion: INT, idempotencyKey: STR }, ['draftId', 'idempotencyKey']),
      (ctx, input) => payrollRunReview(ctx, as(input)),
    ),
    ctxAction(
      'payroll_run_release',
      'write:correctable:internal',
      "Release a reviewed payroll draft: a person fixes it as one run row and its lines, which nothing ever changes; it posts and pays nothing. Only under payroll.mode=inhouse in force; a book whose provider computes the wages answers payroll_mode_not_inhouse. preview:true answers without writing. expectedVersion: the version you read; if the draft moved on since, run_changed and nothing is written. A run that gives back the pension contributions of a released month, all or at least payroll.bvg_given_back_percent of the person's or the company's part (flag bvg_given_back; leftMinor and employerLeftMinor: what stays) is refused bvg_given_back_unconfirmed with the list (givenBack) until givenBackConfirmed:true comes with expectedVersion, and with a reason where payroll.bvg_given_back=reason; show asks nothing. With payroll.run_release_by_other=on the person who entered or calculated the version is refused needs_second_person. Refused contributions_incomplete (open names each person and what is missing), earlier_month_open (months: earlier drafts of the year this month counts on), contributions_outdated (people: an earlier month changed since; calculate again), run_not_reviewed, run_not_draft, reference_missing, person_only for an agent whatever agent.money_release says. Way back: payroll_run_create with reopenRunId while nothing is posted or paid, then payroll_run_correct. Needs hr.payroll and hr.sensitive.",
      ctxSchema({ draftId: STR, expectedVersion: INT, givenBackConfirmed: BOOL, reason: STR, preview: BOOL, idempotencyKey: STR }, ['draftId', 'idempotencyKey']),
      (ctx, input) => payrollRunRelease(ctx, as(input)),
    ),
    ctxAction(
      'payroll_run_correct',
      'write:correctable:internal',
      "Correct a PAID payroll run: compute the month again with the pay as it stands now and keep the difference as a draft of kind correction, minus old for each line that changed and plus the right one (reason: an optional note). The paid run, its entry and its payment stay as they are. Earlier released corrections count. Nothing changed: unchanged:true and no draft. preview:true answers without writing. entries and leaveOut replace those of the run; whoever is in leaveOut is not touched: their month stays as it stands, and the next correction holds them again (a wage goes back through the dates, the pay or the one-off lines). Review and release the draft like any run. Refused use_edit (a draft, or a run nobody was paid from yet), run_draft_exists (one open correction a run), payroll_mode_not_inhouse, person_only for an agent. Needs hr.payroll, hr.sensitive and post.",
      ctxSchema({ runId: STR, reason: STR, entries: RUN_ENTRIES, leaveOut: IDS, buyIns: RUN_BUY_INS, preview: BOOL, idempotencyKey: STR }, ['runId', 'idempotencyKey']),
      (ctx, input) => payrollRunCorrect(ctx, as(input)),
    ),
    ctxAction(
      'payroll_run_post',
      'write:correctable:human-only',
      "Book a released payroll run computed in TILL as one wage journal (US-Q01.12): the wage per wage type and account, the company's share per contribution on its cost account (payroll.ahv_cost_account and the others), both shares on payroll.social_liability_account, the net wages on payroll.net_pay_account, and the difference between the insurer's bill and the rounded lines on payroll.rounding_account. No line names a person. Without confirm: the preview with every line, and nothing is written. confirm:true posts once; the entry's reference is payroll_run:<runId>, and payroll_run_get and list_payroll_runs name it under postings. entryDate: default the last day of the run's month. A wage in kind is booked only where payroll.in_kind_counter_account names an account. Refused run_not_reviewed (a draft), run_already_posted, run_replaced, run_not_posted (a correction before the booking of the run it corrects, or of an earlier correction; a journal from a provider file does not count as one), month_already_posted (a wage journal from a provider file stands for the month; payroll.month_guard), account_unmapped naming the line and its setting, period_locked, payroll_mode_not_inhouse, person_only for an agent. Way back: payroll_run_reverse. Needs hr.payroll, hr.sensitive (the lines are wages) and post.",
      ctxSchema({ runId: STR, entryDate: STR, confirm: BOOL, idempotencyKey: STR }, ['runId', 'idempotencyKey']),
      (ctx, input) => payrollRunPost(ctx, as(input)),
    ),
    ctxAction(
      'payroll_run_reverse',
      'write:correctable:human-only',
      "Take the booking of a payroll run back while nobody was paid from it: posts the reversing entry of its wage journal, dated today (reason: an optional note). The run stays released: it can be booked again, or taken back with payroll_run_create and reopenRunId. wage_journal_reverse on such a journal answers owned_by payroll_run_reverse. Refused run_already_paid (payroll_run_correct corrects a paid run), run_not_posted, run_already_posted (a booked correction of it stands; take that one back first), owned_by reopen_bank_line, period_locked, payroll_mode_not_inhouse, person_only for an agent. Needs hr.payroll, post and cancel_bookings.",
      ctxSchema({ runId: STR, reason: STR, idempotencyKey: STR }, ['runId', 'idempotencyKey']),
      (ctx, input) => payrollRunReverse(ctx, as(input)),
    ),
    ctxAction(
      'payroll_run_pay',
      'write:correctable:human-only',
      "Pay the net wages of a payroll run computed in TILL (US-Q02.7): one pain.001 for the bank and one entry, amounts and people from the run itself. Give runId and bankAccountId; without confirm it previews every transfer, confirm:true writes. The run is booked first (payroll_run_post), unless it comes to nothing on every account. A payment settles the month as booked: a person gets the nets of its booked runs less what they have, so the run of the month goes first (month_unpaid) and takes booked corrections along; what is still open later is paid with the same verb (month_open). What somebody owes the company is recorded as a claim in the same entry (list_payroll_net_claims), a contribution shortfall kept as a negative net after payroll.negative_net; a run that wires nobody writes no file. executionDate with overrideReason: another pay day; default payroll.pay_day, or the next bank day once that has passed. Under payroll.run_release_by_other=on confirm prepares it and another person releases it with releaseRequestId and confirm (withdraw:true takes it back). transmitted is always false: upload the file (painFileId) in e-banking. Where another payment of the month settled somebody's wage it asks (employee_already_paid): alreadyPaid deduct pays them the difference, beside pays this run in full; alreadyPaidEach says it payment by payment, with employeeId for one person. Refused net_pay_off, run_not_posted, run_already_paid, needs_employee_iban, negative_net, no_rows, run_replaced, run_not_reviewed, payroll_mode_not_inhouse, person_only for an agent. Way back: reverse_entry on the entry. Needs hr.payroll, hr.sensitive, pay and post.",
      ctxSchema(
        { runId: STR, bankAccountId: STR, executionDate: STR, overrideReason: STR, alreadyPaid: STR, alreadyPaidEach: { type: 'array', items: { type: 'object', properties: { netPayRunId: STR, employeeId: STR, answer: STR }, required: ['netPayRunId', 'answer'], additionalProperties: false } }, releaseRequestId: STR, withdraw: BOOL, showSteps: BOOL, confirm: BOOL, idempotencyKey: STR },
        ['runId', 'idempotencyKey'],
      ),
      (ctx, input) => payrollRunPay(ctx, as(input)),
    ),
    ctxAction(
      'payroll_run_discard',
      'write:correctable:internal',
      'Close a payroll draft nobody needs (reason: an optional note); its versions stay readable (payroll_run_get) and the month is free for a new draft. expectedVersion: the version you read; if the draft moved on since, run_changed and nothing is written. Refused run_not_draft (released or already discarded), payroll_mode_off, person_only for an agent. Needs hr.payroll.',
      ctxSchema({ draftId: STR, expectedVersion: INT, reason: STR, idempotencyKey: STR }, ['draftId', 'idempotencyKey']),
      (ctx, input) => payrollRunDiscard(ctx, as(input)),
    ),
    ctxAction(
      'list_payroll_runs',
      'read',
      "List the payroll runs computed in TILL, newest month first, by month or year: open drafts (created, calculated, reviewed) and released runs with their state read from the ledger (released, posted, paid); all:true adds discarded drafts and replaced runs. Without hr.sensitive the sums are withheld (sensitiveRestricted). Creates nothing. Needs hr.payroll.",
      ctxSchema({ month: STR, year: INT, all: BOOL }),
      (ctx, input) => listPayrollRuns(ctx, as(input)),
    ),
    ctxAction(
      'payroll_run_get',
      'read',
      'Read one payroll draft (draftId) or released run (runId): its lines, sums, flags (of a closed run only what it was released without), the lines that hold once corrections of it were released (standing), every version with who did it and what was entered, its bookings (postings) and payments, warnings (payroll_residue_open: a shortfall nobody recorded; run_revived: two payments stand; paid_run_not_posted: a payment stands and its run is not booked), how long it is kept (hr.retention_years), and exactly what it was computed from (pay rows, wage-type versions, statutory rows, settings). recalculate:true computes that stored record again and answers identical:true, or the lines that differ; later changes of settings, pay or the catalogue never alter it. Needs hr.payroll and hr.sensitive.',
      ctxSchema({ draftId: STR, runId: STR, recalculate: BOOL }),
      (ctx, input) => payrollRunGet(ctx, as(input)),
    ),
    ctxAction(
      'payroll_year_choices_get',
      'read',
      "What the contributions of a payroll year are computed with where the law leaves the company a choice (year): choices, whether they are fixed (the first released run of the year writes the settings down; from then on every run and correction of the year reads that row), where today's settings differ from them (settingsDiffer: they count from the next year on), and every change with who, when and why (history). Creates nothing. Needs hr.payroll.",
      ctxSchema({ year: INT }, ['year']),
      (ctx, input) => payrollYearChoicesGet(ctx, as(input)),
    ),
    ctxAction(
      'payroll_year_choices_set',
      'write:correctable:internal',
      "Change what a payroll year already fixed computes its contributions with, for the whole year: a person's decision. Give the year and only the choices to change: alvCeilingMethod (cumulative|monthly), smallWageRule (agreed_year|when_crossed), smallWageCatchup (month_crossed|year_end), catchupShortfall (claim|as_negative_net), householdEmployer (off|on), cultureEmployer (off|on), refundOrder (newest_first|oldest_first), fundChangeInMonth (ask|last_day|first_day), bvgPartMonth (on_the_15th|days|full_month), bvgWageChange (from_change|next_january), bvgOwnCredits (off|on); reason is optional. Released runs stay as they are; the next run of the year, or a correction of its December, settles the difference. preview:true answers without writing. Refused year_choices_open while no run of the year is released (change the setting instead), payroll_mode_not_inhouse in a book whose provider computes the wages, payroll_mode_off, person_only for an agent. Way back: the same call with the values before. Needs hr.payroll.",
      ctxSchema(
        {
          year: INT, alvCeilingMethod: STR, smallWageRule: STR, smallWageCatchup: STR, catchupShortfall: STR, householdEmployer: STR, cultureEmployer: STR, refundOrder: STR, fundChangeInMonth: STR,
          bvgPartMonth: STR, bvgWageChange: STR, bvgOwnCredits: STR,
          reason: STR, preview: BOOL, idempotencyKey: STR,
        },
        ['year', 'idempotencyKey'],
      ),
      (ctx, input) => payrollYearChoicesSet(ctx, as(input)),
    ),
    ctxAction(
      'payroll_ytd_import',
      'write:correctable:internal',
      "Read what an earlier payroll program paid and charged this year from a CSV you exported from it (contentBase64), for a start within the year: year, throughMonth (the last month it holds). columnMap names the header of each column: ahv_nr, personnel_number or employee_id for the person; month (2027-03, 03.2027 or 3): one row for each person and month, 0.00 where nothing was paid; gross, deductions; ahv_gross and alv_gross (the wage before allowance, exemption or ceiling, without a family member's wage in kind that is free), ahv_base and alv_base (the wage it charged); optional ahv_gross_after (of ahv_gross the part earned after the reference age), uvg_base, bvg_base, qst_base. The runs of the year go on from these months and even out what was charged too much or too little. A file without month holds sums of the year (gross, ahv_base, deductions, the others optional): it is kept, and no run of the year can start from it (ytd_needs_months). By month, two things are asked before the write: asked {employeeId: true|false}, for people within the small-wage limit with contributions taken (askedMissing names them), whether they had asked for these; and employmentsConfirmed:true, once a person has looked at employments, the ones the book holds. Amounts are positive. Without confirm it shows each person's values and writes nothing. controlSums {gross, ahv_base, ...} in Rappen, or a total row at the end of the file, must equal the rows, else ytd_mismatch. The warning ytd_overlaps_run names released runs of the months the file holds. The file, its digest and the map stay with the rows (under payroll.mode=handoff in the workspace's own trial payroll file, never as a stored file). replaces corrects an import, withdraw:true takes it back (reason: an optional note). The warning ytd_missing names months without a row, ytd_waiver_missing people charged on the whole wage after the reference age without a waiver in the book. Refused no_rows, unmapped_column, ytd_rows_invalid (every bad line named), ytd_asked_missing, employments_unconfirmed, ytd_already_imported, payroll_mode_off, person_only for an agent. Needs hr.payroll and hr.sensitive.",
      ctxSchema(
        { year: INT, throughMonth: STR, contentBase64: STR, fileName: STR, encoding: STR, columnMap: MAP, controlSums: MAP, asked: MAP, employmentsConfirmed: BOOL, replaces: STR, withdraw: BOOL, reason: STR, confirm: BOOL, idempotencyKey: STR },
        ['year', 'idempotencyKey'],
      ),
      (ctx, input) => payrollYtdImport(ctx, as(input)),
    ),
    ctxAction(
      'list_payroll_ytd',
      'read',
      'List the year values imported from the earlier payroll program, per import and person; history:true adds replaced and withdrawn imports; importId answers one with its file. Creates nothing. Needs hr.payroll and hr.sensitive.',
      ctxSchema({ year: INT, importId: STR, history: BOOL }),
      (ctx, input) => listPayrollYtd(ctx, as(input)),
    ),
  ]);
}
