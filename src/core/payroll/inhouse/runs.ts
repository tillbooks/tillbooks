/**
 * Lohn L4, US-Q04.36 to .39 and US-Q02.20: THE RUN, from draft to release.
 *
 *   payroll_run_create     a draft for a month; `reopenRunId` takes a released run back that nobody posted or paid
 *   payroll_run_calculate  compute it (again), after an edit of the one-off lines or of who is left out
 *   payroll_run_review     flags and sums; the calculation is marked as reviewed
 *   payroll_run_release    a person fixes it: one row and its lines in the append-only `payroll_runs` (live realm only)
 *   payroll_run_correct    a new run that takes back the changed lines of a PAID run and adds the right ones (live only)
 *   payroll_run_discard    close a draft nobody needs
 *   list_payroll_runs, payroll_run_get
 *
 * Under `payroll.mode = handoff` everything up to the review lands in the workspace's shadow file and nothing can be
 * released; nothing here posts, pays or writes a file in either realm (L7). A change of a draft is a new version of it, so
 * a review stands only for the exact calculation it saw. A run shows what each person earns: whoever reads its amounts,
 * calculates, reviews, releases or corrects it needs `hr.sensitive` beside `hr.payroll`, as for the pay itself (R-L50).
 */

import { isGovernedSeat, samePerson } from '../../access/capability.js';
import type { WorkspaceContext } from '../../context.js';
import { err, ok } from '../../result.js';
import type { Result } from '../../result.js';
import { getSetting } from '../../settings/settings.js';
import { isCalendarDay } from '../../time/day.js';
import { todayOf } from '../profile.js';
import { bookPeople, bookPerson, employedUpTo, keptUntil } from './bookFacts.js';
import { payrollModeOf, realmRead, realmWrite } from './realm.js';
import type { PayrollRealm, RealmAudit } from './realm.js';
import { computeRun, isContribution, linesOfPerson, socialOutcomes, sumsOf } from './runCompute.js';
import type { ComputedRun, RunLine, RunRecord, RunSums, UsedPerson } from './runCompute.js';
import { buyInsNotTaken } from './pension.js';
import { buyInLeft, deductionFlags, pensionAskedAbout, runFlags } from './runFlags.js';
import { pensionQuestions } from './pensionDuty.js';
import type { RunFlag } from './runFlags.js';
import { lastDayOf, recordOf } from './runRecord.js';
import type { RecordNotes } from './runRecord.js';
import {
  calculationOf, draftHeads, draftLines, handsOf, isOpen, isPosted, listSettled, monthAsItStands, paymentsOf, postingsOf, releasedRuns, runLines, standingChain, standingLines, standingRuns, stepsOf, sumColumns, writeDraftLines, writeRun, writeStep,
} from './runStore.js';
import type { BuyIn, DraftRow, RunEntry, RunInputs, RunRow } from './runStore.js';
import { openWarnings, runStateOf } from './monthBalance.js';
import { liableInYear, monthsBetween, shortfallsOf, socialOf } from './social.js';
import type { PersonSocial } from './social.js';
import { minorOf, statutoryIn } from './statutory.js';
import { personPayRows } from './personPay.js';
import type { PersonPayRow } from './personPay.js';
import { isResult, notText, textOrNull } from './versions.js';
import { ensureWagetypeSeed, usableWagetype } from './wagetypes.js';
import { contractOf, insurerRows } from './insurers.js';
import { pensionGivenBack } from './pensionGivenBack.js';
import { fixYearChoices } from './yearChoices.js';

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_MINOR = 100_000_000_000;
const MAX_ENTRIES = 1000;
const MIN_CONTRIBUTION = 'ahv.min_contribution_year';
const NO_INPUTS: RunInputs = { entries: [], leaveOut: [] };

interface EditInput {
  readonly entries?: unknown;
  readonly leaveOut?: unknown;
  readonly buyIns?: unknown;
}

const salaryAccess = (ctx: WorkspaceContext): Result | null => {
  const held = ctx.capabilities.assert('hr.sensitive');
  return held.ok ? null : held;
};

type Work = Pick<RunEntry, 'workFrom' | 'workTo' | 'workYear'>;
const WORK_YEAR_FIELDS = ['requestedOn', 'beforeInsuredEvent', 'contributionsMinor', 'officeReference'] as const;

/** Whether a line sent again names the same work months and the same case as the line the draft holds. */
function sameWork(held: Work, e: Record<string, unknown>): boolean {
  const facts = (w: unknown): unknown[] => (typeof w === 'object' && w !== null ? WORK_YEAR_FIELDS.map((f) => (w as Record<string, unknown>)[f] ?? null) : []);
  return (held.workFrom ?? null) === (e.workFrom ?? null) && (held.workTo ?? null) === (e.workTo ?? null) && JSON.stringify(facts(held.workYear)) === JSON.stringify(facts(e.workYear));
}

/**
 * US-Q04.53: the months a line was earned in, and the Sonderregelung with its four facts: the person asked for it, before
 * the insured event, paid less than the minimum contribution in the work year, and the office confirmed it.
 */
function readWork(ctx: WorkspaceContext, realm: PayrollRealm, month: string, at: string, e: Record<string, unknown>): Work | Result {
  const { workFrom, workTo, workYear } = e;
  if ((workFrom ?? null) === null && (workTo ?? null) === null) return (workYear ?? null) === null ? {} : err('invalid_input', { field: `${at}.workFrom`, reason: 'the months the payment was earned in' });
  for (const [field, m] of [['workFrom', workFrom], ['workTo', workTo]] as const) if (typeof m !== 'string' || !MONTH.test(m)) return err('invalid_input', { field: `${at}.${field}`, reason: 'YYYY-MM' });
  const [from, to] = [workFrom as string, workTo as string];
  if (from > to || to > month) return err('invalid_input', { field: `${at}.workTo`, reason: 'from workFrom up to the month of the run' });
  if ((workYear ?? null) === null) return { workFrom: from, workTo: to };
  if (typeof workYear !== 'object' || Array.isArray(workYear)) return err('invalid_input', { field: `${at}.workYear` });
  const w = workYear as Record<string, unknown>;
  const extra = Object.keys(w).find((k) => !(WORK_YEAR_FIELDS as readonly string[]).includes(k));
  if (extra !== undefined) return err('invalid_input', { field: `${at}.workYear.${extra}` });
  if (typeof w.requestedOn !== 'string' || !isCalendarDay(w.requestedOn) || w.requestedOn > todayOf(ctx)) return err('invalid_input', { field: `${at}.workYear.requestedOn`, reason: 'the day of the written request, up to today' });
  if (!Number.isInteger(w.contributionsMinor) || (w.contributionsMinor as number) < 0) return err('invalid_input', { field: `${at}.workYear.contributionsMinor`, reason: 'the AHV/IV/EO paid for the work year, both sides, earlier late payments for it included, in Rappen' });
  const year = Number(from.slice(0, 4));
  const refuse = (reason: string, more: Record<string, unknown> = {}): Result => err('sonderregelung_not_applicable', { field: `${at}.workYear`, year, reason, ...more });
  if (to.slice(0, 4) !== from.slice(0, 4) || from.slice(0, 4) >= month.slice(0, 4)) return refuse('the payment was earned in one year before the year of the run');
  if (w.beforeInsuredEvent !== true) return refuse('the request must be made before the insured event');
  if (typeof w.officeReference !== 'string' || w.officeReference.trim() === '' || w.officeReference.length > 120) return refuse('the compensation office has to confirm it; enter its reference');
  const minimum = statutoryIn(ctx, realm, { key: MIN_CONTRIBUTION, year });
  if (minimum === undefined) return err('statutory_value_missing', { key: MIN_CONTRIBUTION, year });
  const minimumMinor = minorOf(minimum.value);
  if ((w.contributionsMinor as number) >= minimumMinor) return refuse('the contributions of that year reach the minimum contribution', { minimumMinor });
  return { workFrom: from, workTo: to, workYear: { requestedOn: w.requestedOn, beforeInsuredEvent: true, contributionsMinor: w.contributionsMinor as number, officeReference: w.officeReference.trim() } };
}

/** What a person typed for the run, checked against the people and the wage types; the inputs kept, or the refusal. */
function readInputs(ctx: WorkspaceContext, realm: PayrollRealm, month: string, input: EditInput, before: RunInputs): RunInputs | Result {
  let entries = before.entries;
  let leaveOut = before.leaveOut;
  let buyIns = before.buyIns ?? [];
  if (input.entries !== undefined) {
    if (!Array.isArray(input.entries) || input.entries.length > MAX_ENTRIES) return err('invalid_input', { field: 'entries', reason: `a list of at most ${MAX_ENTRIES} lines` });
    const read: RunEntry[] = [];
    // A line the draft holds already is taken as it stands (they left since, the wage type was retired since): the whole
    // list can still be sent, and the flags say what is wrong with it. A new line is checked in full.
    const held = [...before.entries];
    const employed = new Set(bookPeople(ctx).filter((p) => employedUpTo(p, lastDayOf(month))).map((p) => p.id));
    for (const [i, raw] of (input.entries as unknown[]).entries()) {
      const at = `entries[${i}]`;
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return err('invalid_input', { field: at });
      const e = raw as Record<string, unknown>;
      const extra = Object.keys(e).find((k) => !['employeeId', 'employment', 'wagetypeNumber', 'amountMinor', 'label', 'workFrom', 'workTo', 'workYear'].includes(k));
      if (extra !== undefined) return err('invalid_input', { field: `${at}.${extra}` });
      if (typeof e.employeeId !== 'string' || bookPerson(ctx, e.employeeId) === undefined) return err('not_found', { field: `${at}.employeeId` });
      const same = held.findIndex((b) => b.employeeId === e.employeeId && b.employment === (e.employment ?? 1) && b.wagetypeNumber === String(e.wagetypeNumber) && b.amountMinor === e.amountMinor && b.label === (e.label ?? null) && sameWork(b, e));
      if (same >= 0) {
        read.push(...held.splice(same, 1));
        continue;
      }
      // Whoever left can still be paid; before the first day of work there is nothing to pay.
      if (!employed.has(e.employeeId)) return err('invalid_input', { field: `${at}.employeeId`, reason: 'this person was not employed up to the month of the run' });
      const employment = e.employment ?? 1;
      if (!Number.isInteger(employment) || (employment as number) < 1 || (employment as number) > 9) return err('invalid_input', { field: `${at}.employment`, reason: '1 to 9' });
      if (!Number.isInteger(e.amountMinor) || (e.amountMinor as number) <= 0 || (e.amountMinor as number) > MAX_MINOR) return err('invalid_input', { field: `${at}.amountMinor`, reason: 'a positive amount in Rappen' });
      if (e.label !== undefined && e.label !== null && (typeof e.label !== 'string' || e.label.length > 120)) return err('invalid_input', { field: `${at}.label` });
      const type = usableWagetype(ctx, realm, String(e.wagetypeNumber), `${at}.wagetypeNumber`);
      if (isResult(type)) return type;
      const work = readWork(ctx, realm, month, at, e);
      if (isResult(work)) return work;
      read.push({ employeeId: e.employeeId, employment: employment as number, wagetypeNumber: type.number, amountMinor: e.amountMinor as number, label: textOrNull(e.label), ...work });
    }
    entries = read;
  }
  if (input.leaveOut !== undefined) {
    if (!Array.isArray(input.leaveOut) || !input.leaveOut.every((id) => typeof id === 'string')) return err('invalid_input', { field: 'leaveOut', reason: 'a list of employee ids' });
    const unknown = (input.leaveOut as string[]).findIndex((id) => bookPerson(ctx, id) === undefined);
    if (unknown >= 0) return err('not_found', { field: `leaveOut[${unknown}]` });
    leaveOut = [...new Set(input.leaveOut as string[])].sort();
  }
  if (input.buyIns !== undefined) {
    if (!Array.isArray(input.buyIns) || input.buyIns.length > MAX_ENTRIES) return err('invalid_input', { field: 'buyIns', reason: `a list of at most ${MAX_ENTRIES} lines` });
    const funds = new Set(insurerRows(realm, ctx.workspaceId).filter((r) => r.record === 'contract' && r.kind === 'bvg').map((r) => r.contract_id));
    const employed = new Set(bookPeople(ctx).filter((p) => employedUpTo(p, lastDayOf(month))).map((p) => p.id));
    const read: BuyIn[] = [];
    for (const [i, raw] of (input.buyIns as unknown[]).entries()) {
      const at = `buyIns[${i}]`;
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return err('invalid_input', { field: at });
      const b = raw as Record<string, unknown>;
      const extra = Object.keys(b).find((k) => !['employeeId', 'contractId', 'amountMinor'].includes(k));
      if (extra !== undefined) return err('invalid_input', { field: `${at}.${extra}` });
      if (typeof b.employeeId !== 'string' || bookPerson(ctx, b.employeeId) === undefined) return err('not_found', { field: `${at}.employeeId` });
      const same = buyIns.find((x) => x.employeeId === b.employeeId && x.contractId === b.contractId && x.amountMinor === b.amountMinor);
      if (same === undefined && !employed.has(b.employeeId)) return err('invalid_input', { field: `${at}.employeeId`, reason: 'this person was not employed up to the month of the run' });
      if (typeof b.contractId !== 'string' || !funds.has(b.contractId)) return err('insurer_unknown', { field: `${at}.contractId`, contractId: b.contractId, reason: 'a contract of a pension fund' });
      if (!Number.isInteger(b.amountMinor) || (b.amountMinor as number) <= 0 || (b.amountMinor as number) > MAX_MINOR) return err('invalid_input', { field: `${at}.amountMinor`, reason: 'a positive amount in Rappen' });
      read.push({ employeeId: b.employeeId, contractId: b.contractId, amountMinor: b.amountMinor as number });
    }
    buyIns = read;
  }
  const both = entries.findIndex((e) => leaveOut.includes(e.employeeId));
  if (both >= 0) return err('invalid_input', { field: `entries[${both}].employeeId`, reason: 'this person is left out of the run: send entries without their lines, too' });
  return { entries, leaveOut, ...(buyIns.length === 0 ? {} : { buyIns }) };
}

const inputsOf = (row: DraftRow): RunInputs => JSON.parse(row.inputs_json) as RunInputs;
const recordOfRow = (row: { readonly record_json: string | null }): RunRecord => JSON.parse(row.record_json!) as RunRecord;

/**
 * What an open draft would be calculated from now. A correction keeps the pro-rata basis and the rounding of the run
 * it corrects: a setting changed since must not move the wages of everyone else in it. The choices about contributions are
 * the year's (`yearChoices.ts`), the same for every run of it.
 */
function freshRecord(ctx: WorkspaceContext, realm: PayrollRealm, draft: Pick<DraftRow, 'run_month' | 'run_kind' | 'corrects_run_id' | 'reopens_run_id'>, inputs: RunInputs): { record: RunRecord; notes: RecordNotes } {
  const at = { month: draft.run_month, kind: draft.run_kind, inputs, reopens: draft.reopens_run_id };
  if (draft.corrects_run_id === null) return recordOf(ctx, realm, { ...at, corrects: null });
  const runs = releasedRuns(realm, ctx.workspaceId);
  const { prorataBasis, rounding } = recordOfRow(runs.find((r) => r.id === draft.corrects_run_id)!);
  return recordOf(ctx, realm, { ...at, corrects: { runId: draft.corrects_run_id, lines: standingLines(realm, ctx.workspaceId, runs, draft.corrects_run_id) }, settings: { prorataBasis, rounding } });
}

/** What people owe the company after a month whose deductions are more than their wage: it is paid out to nobody. */
const owedIn = (kind: RunRecord['kind'], lines: readonly RunLine[]): number => (kind === 'regular' ? shortfallsOf(lines).reduce((n, s) => n + s.amountMinor, 0) : 0);

const sumsView = (s: RunSums, owedMinor = 0): Record<string, number> => ({
  grossMinor: s.grossMinor,
  deductionsMinor: s.deductionsMinor,
  // The three sums of US-Q04.37: what is paid out, what the wages cost on top, what goes to the insurers and the tax office.
  netToPayMinor: s.netMinor + owedMinor,
  ...(owedMinor === 0 ? {} : { owedByEmployeesMinor: owedMinor }),
  employerCostMinor: s.employerMinor,
  toInsurersAndTaxMinor: s.deductionsMinor + s.employerMinor,
});

const sumsOfRow = (r: DraftRow | RunRow): RunSums | null =>
  r.gross_minor === null || r.net_minor === null ? null : { grossMinor: r.gross_minor, deductionsMinor: r.deductions_minor ?? 0, netMinor: r.net_minor, employerMinor: r.employer_minor ?? 0 };

/** Which draft, and the version of it the caller has seen (left out: the newest). */
interface DraftInput {
  readonly draftId: string;
  readonly expectedVersion?: number;
  readonly idempotencyKey?: string;
}

/**
 * A draft's open row, or why the draft takes no change. `expectedVersion` is the version somebody decided on: where the
 * draft moved on since, nothing is written, so nobody releases figures they never saw or overwrites another's line.
 */
function openDraft(ctx: WorkspaceContext, realm: PayrollRealm, { draftId, expectedVersion }: DraftInput): { head: DraftRow; steps: DraftRow[] } | Result {
  if (typeof draftId !== 'string' || draftId === '') return err('invalid_input', { field: 'draftId' });
  if (expectedVersion !== undefined && !Number.isInteger(expectedVersion)) return err('invalid_input', { field: 'expectedVersion', reason: 'the version of the draft you read' });
  const steps = stepsOf(realm, ctx.workspaceId, draftId);
  const head = steps[steps.length - 1];
  if (head === undefined) {
    // A released run named by its own id: it is no draft any more.
    const run = releasedRuns(realm, ctx.workspaceId).find((r) => r.id === draftId);
    return run === undefined ? err('not_found', { field: 'draftId' }) : err('run_not_draft', { runId: run.id, reason: 'a released run is never changed' });
  }
  if (!isOpen(head)) return err('run_not_draft', { draftId, state: head.step, ...(head.run_id === null ? {} : { runId: head.run_id }), reason: head.step === 'released' ? 'a released run is never changed' : 'this draft was discarded' });
  if (expectedVersion !== undefined && expectedVersion !== head.version) {
    return err('run_changed', { draftId, version: head.version, state: head.step, by: head.created_by, at: head.created_at, hint: 'payroll_run_get reads the draft as it stands now' });
  }
  return { head, steps };
}

const personsDecision = (ctx: WorkspaceContext, what: string): Result | null =>
  isGovernedSeat(ctx.store, ctx.actor) ? err('person_only', { reason: `a person ${what}, never an agent` }) : null;

/** A verb of the live realm only (Q00, the mode table): refused on a `handoff` book before anything is read. */
function liveOnly(ctx: WorkspaceContext): Result | null {
  const mode = payrollModeOf(ctx);
  if (mode === 'off') return err('payroll_mode_off', { reason: 'payroll is switched off for this book' });
  return mode === 'inhouse' ? null : notInhouse();
}
const notInhouse = (): Result => err('payroll_mode_not_inhouse', { reason: 'the payroll of this book still comes from your provider; a run computed here is a trial and is not released' });

// --- create -----------------------------------------------------------------------------------------------------------

export interface RunCreateInput extends EditInput {
  readonly month: string;
  readonly kind?: string;
  readonly reopenRunId?: string;
  readonly reason?: string;
  readonly idempotencyKey?: string;
}

/** `payroll_run_create`: one open draft per month; months are independent, so January opens while December is still open. */
export function payrollRunCreate(ctx: WorkspaceContext, input: RunCreateInput): Result {
  if (typeof input.month !== 'string' || !MONTH.test(input.month)) return err('invalid_input', { field: 'month', reason: 'YYYY-MM' });
  if (input.kind !== undefined && input.kind !== 'regular') {
    return err('invalid_kind', { kind: input.kind, values: ['regular'], ...(input.kind === 'correction' ? { hint: 'payroll_run_correct makes a correction run from the run it corrects' } : {}) });
  }
  const reason = textOrNull(input.reason);
  return realmWrite(ctx, 'payroll_run_create', input as unknown as Record<string, unknown>, (realm, audit) => {
    ensureWagetypeSeed(ctx, realm, audit);
    const open = draftHeads(realm, ctx.workspaceId).find((d) => isOpen(d) && d.run_month === input.month && d.run_kind === 'regular');
    if (open !== undefined) return err('run_draft_exists', { draftId: open.draft_id, month: input.month, reason: 'the month has an open draft; change that one or discard it' });
    const runs = releasedRuns(realm, ctx.workspaceId);
    const standing = standingRuns(runs).find((r) => r.run_kind === 'regular' && r.run_month === input.month);
    let before = NO_INPUTS;
    let corrections: string[] = [];
    if (input.reopenRunId !== undefined) {
      const run = runs.find((r) => r.id === input.reopenRunId);
      if (run === undefined) return err('not_found', { field: 'reopenRunId' });
      if (run.id !== standing?.id) return err('invalid_input', { field: 'reopenRunId', reason: 'the released run of this month that stands' });
      const stuck = mayReopen(ctx, realm, runs, run);
      if (stuck !== null) return stuck;
      corrections = standingChain(runs, run.id).filter((r) => r.id !== run.id).map((r) => r.id);
      before = newestInputs(ctx, realm, runs, run.id);
    } else if (standing !== undefined) {
      return err('run_month_released', { runId: standing.id, month: input.month, state: runStateOf(ctx, realm, runs, standing), hint: 'reopenRunId takes it back while it is neither posted nor paid; payroll_run_correct corrects a paid run' });
    }
    const inputs = readInputs(ctx, realm, input.month, input, before);
    if (isResult(inputs)) return inputs;
    const draft = writeStep(ctx, realm, undefined, { step: 'created', run_month: input.month, run_kind: 'regular', reopens_run_id: input.reopenRunId ?? null, inputs_json: JSON.stringify(inputs), reason });
    audit.record('payroll_run_draft', draft.draft_id, input.reopenRunId === undefined ? 'created' : 'reopened');
    return ok({ draftId: draft.draft_id, version: draft.version, month: draft.run_month, kind: draft.run_kind, state: 'created', ...(input.reopenRunId === undefined ? {} : { reopens: input.reopenRunId }), ...(corrections.length === 0 ? {} : { reopensCorrections: corrections }), realm: realm.kind });
  });
}

/**
 * What the newest standing version of a month was calculated from: the run's inputs, or those of its last correction.
 * Whoever was left out of that correction and stands in the month is in it again, with the one-off lines of the version
 * that last held them: leaving out is for one correction.
 */
function newestInputs(ctx: WorkspaceContext, realm: PayrollRealm, runs: readonly RunRow[], runId: string): RunInputs {
  const versions = standingChain(runs, runId).reverse().map((r) => inputsOf(stepsOf(realm, ctx.workspaceId, r.draft_id).pop()!));
  const newest = versions[0]!;
  const stands = new Set(standingLines(realm, ctx.workspaceId, runs, runId).map((l) => l.employeeId));
  const back = newest.leaveOut.filter((id) => stands.has(id));
  if (back.length === 0) return newest;
  const theirs = back.flatMap((id) => versions.find((v) => !v.leaveOut.includes(id))?.entries.filter((e) => e.employeeId === id) ?? []);
  // Their buy-ins too, as that version had them.
  const buyIns = [...(newest.buyIns ?? []).filter((b) => !back.includes(b.employeeId)), ...back.flatMap((id) => versions.find((v) => !v.leaveOut.includes(id))?.buyIns?.filter((b) => b.employeeId === id) ?? [])];
  return { ...(buyIns.length === 0 ? {} : { buyIns }), entries: [...newest.entries, ...theirs], leaveOut: newest.leaveOut.filter((id) => !stands.has(id)) };
}

/** The open correction of a run, or undefined. */
const openCorrection = (ctx: WorkspaceContext, realm: PayrollRealm, runId: string): DraftRow | undefined =>
  draftHeads(realm, ctx.workspaceId).find((d) => isOpen(d) && d.corrects_run_id === runId);

const replacedBy = (runs: readonly RunRow[], runId: string): Result => err('run_replaced', { runId, by: runs.find((r) => r.replaces_run_id === runId)!.id });

/**
 * Why a released run is not taken back: it is in the ledger or paid (append-only, D282 decision 7), or somebody is
 * correcting it at the moment: that correction would be left without its run (R-L88).
 */
function mayReopen(ctx: WorkspaceContext, realm: PayrollRealm, runs: readonly RunRow[], run: RunRow): Result | null {
  if (!standingRuns(runs).some((r) => r.id === run.id)) return replacedBy(runs, run.id);
  // A booked or paid correction too: its difference would stay in the ledger without the run it belongs to.
  const chain = [...standingChain(runs, run.id)].reverse();
  const paid = chain.find((r) => paymentsOf(ctx, r.id).some((p) => p.stands));
  if (paid !== undefined || listSettled(ctx, chain)) {
    return err('run_already_paid', { runId: paid?.id ?? run.id, month: run.run_month, ...(paid === undefined || paid.id === run.id ? { hint: 'payroll_run_correct corrects a paid run' } : { reason: 'a correction of this month was paid' }) });
  }
  const booked = chain.find((r) => isPosted(ctx, r.id));
  if (booked !== undefined) return err('run_already_posted', { runId: booked.id, month: run.run_month, hint: 'payroll_run_reverse takes its booking back first' });
  const open = openCorrection(ctx, realm, run.id);
  return open === undefined ? null : err('run_draft_exists', { draftId: open.draft_id, month: run.run_month, reason: 'this run has an open correction; release it or discard it first' });
}

// --- calculate --------------------------------------------------------------------------------------------------------

export interface RunCalculateInput extends EditInput, DraftInput {}

/** What the lines of an answer need besides themselves: the names, and the pay rows they were computed from (never changed). */
interface LineFacts {
  readonly names: ReadonlyMap<string, string>;
  readonly pay: ReadonlyMap<string, PersonPayRow>;
}

/**
 * Whose wage a line is, so that one month is compared with another line by line and nothing is guessed: a basis line names
 * its days and whether it is paid by the hour, a line of every month its item.
 */
function sourceOf(l: RunLine, row: PersonPayRow | undefined): Record<string, unknown> {
  if (l.origin === 'recurring') return row === undefined ? {} : { itemId: row.item_id };
  return l.origin === 'basis' ? { ...(row === undefined ? {} : { basis: row.basis }), from: l.from, to: l.to } : {};
}

const lineView = ({ names, pay }: LineFacts) => (l: RunLine & { id?: string }): Record<string, unknown> => ({
  ...(l.id === undefined ? {} : { lineId: l.id }),
  employeeId: l.employeeId,
  name: names.get(l.employeeId) ?? null,
  employment: l.employment,
  origin: l.origin,
  wagetypeNumber: l.wagetypeNumber,
  label: l.label,
  kind: l.lineKind,
  amountMinor: l.amountMinor,
  ...(isContribution(l)
    ? // The wage or sum it is taken on, and the percent: 53/1000 is 5.3.
      { code: l.sourceId, baseMinor: l.rateMinor, pct: String(Number(((l.shareNum! * 100) / l.shareDen!).toFixed(5))), ...(l.from === null ? {} : { from: l.from, to: l.to }) }
    : {
        ...(l.rateMinor === l.amountMinor || l.rateMinor === null ? {} : { rateMinor: l.rateMinor }),
        ...sourceOf(l, pay.get(l.sourceId ?? '')),
        ...(l.shareNum === null ? {} : { days: `${l.shareNum}/${l.shareDen}` }),
        ...(l.origin === 'entry' && l.from !== null ? { workFrom: l.from.slice(0, 7), workTo: l.to!.slice(0, 7) } : {}),
      }),
  accountNumber: l.accountNumber,
  ...(l.costCenterId === null ? {} : { costCenterId: l.costCenterId }),
  ...(l.projectId === null ? {} : { projectId: l.projectId }),
  ...(l.phaseId === null ? {} : { phaseId: l.phaseId }),
  ...(l.reversesLineId === null ? {} : { reversesLineId: l.reversesLineId }),
  ...(l.referenceMissing ? { referenceMissing: true } : {}),
  ...(l.catchupAsNegativeNet ? { catchupAsNegativeNet: true } : {}),
});

const lineFacts = (ctx: WorkspaceContext, realm: PayrollRealm, record: RunRecord, lines: readonly RunLine[]): LineFacts => {
  const names = new Map(record.people.map((p) => [p.employeeId, p.name]));
  for (const l of lines) if (!names.has(l.employeeId)) names.set(l.employeeId, bookPerson(ctx, l.employeeId)?.name ?? '');
  const people = [...new Set(lines.map((l) => l.employeeId))];
  return { names, pay: new Map(people.flatMap((id) => personPayRows(realm, ctx.workspaceId, id)).map((r) => [r.id, r])) };
};

/** The answer of a calculation: its lines, sums and flags. */
function calculationView(ctx: WorkspaceContext, realm: PayrollRealm, record: RunRecord, run: ComputedRun, flags: readonly RunFlag[]): Record<string, unknown> {
  return { lines: run.lines.map(lineView(lineFacts(ctx, realm, record, run.lines))), sums: sumsView(run.sums, owedIn(record.kind, run.lines)), flags };
}

/** A record with what the run would give back of pension contributions; the lines are those of the calculation. */
function withGivenBack(ctx: WorkspaceContext, realm: PayrollRealm, draft: Pick<DraftRow, 'run_month' | 'reopens_run_id'>, record: RunRecord, lines: readonly RunLine[]): RunRecord {
  const back = pensionGivenBack(realm, ctx.workspaceId, { month: draft.run_month, reopens: draft.reopens_run_id }, lines, getSetting<number>(ctx, 'payroll.bvg_given_back_percent'));
  if (back.length === 0) return record;
  const insurers = insurerRows(realm, ctx.workspaceId);
  return { ...record, givenBack: back.map((b) => ({ ...b, name: bookPerson(ctx, b.employeeId)?.name ?? '', contract: contractOf(insurers, b.contractId)?.name ?? '' })) };
}

/** Write the next calculation of a draft, unless it is the one the draft stands on already. */
function calculate(ctx: WorkspaceContext, realm: PayrollRealm, audit: RealmAudit, steps: readonly DraftRow[], inputs: RunInputs): Result {
  const head = steps[steps.length - 1]!;
  const { record: gathered, notes } = freshRecord(ctx, realm, head, inputs);
  if (gathered.people.length === 0 && gathered.corrects === null) {
    return err('no_rows', { month: head.run_month, personPayMissing: notes.withoutPay.map((p) => ({ employeeId: p.id, name: p.name })), ...(gathered.pensionAsked === undefined ? {} : { pensionToAsk: gathered.pensionAsked }), reason: 'nobody employed in this month has pay' });
  }
  const run = computeRun(gathered);
  const record = withGivenBack(ctx, realm, head, gathered, run.lines);
  const view = { draftId: head.draft_id, month: head.run_month, kind: head.run_kind, ...calculationView(ctx, realm, record, run, [...runFlags(ctx, realm, record, run.lines, notes, false), ...lastYearFlags(ctx, realm, head.run_month)]), realm: realm.kind };
  const last = calculationOf(steps);
  if (last !== undefined && last.record_json === JSON.stringify(record) && last.inputs_json === JSON.stringify(inputs)) {
    return ok({ ...view, version: head.version, state: head.step, unchanged: true });
  }
  const row = writeStep(ctx, realm, head, { step: 'calculated', inputs_json: JSON.stringify(inputs), record_json: JSON.stringify(record), ...sumColumns(run.sums) });
  writeDraftLines(ctx, realm, row.id, run.lines);
  audit.record('payroll_run_draft', head.draft_id, 'calculated');
  return ok({ ...view, version: row.version, state: 'calculated' });
}

/** `payroll_run_calculate`: gross to net of a draft, after the edits given with it. The same inputs give the same answer. */
export function payrollRunCalculate(ctx: WorkspaceContext, input: RunCalculateInput): Result {
  const held = salaryAccess(ctx);
  if (held !== null) return held;
  return realmWrite(ctx, 'payroll_run_calculate', input as unknown as Record<string, unknown>, (realm, audit) => {
    ensureWagetypeSeed(ctx, realm, audit);
    const draft = openDraft(ctx, realm, input);
    if (isResult(draft)) return draft;
    const inputs = readInputs(ctx, realm, draft.head.run_month, input, inputsOf(draft.head));
    if (isResult(inputs)) return inputs;
    return calculate(ctx, realm, audit, draft.steps, inputs);
  });
}

// --- review -----------------------------------------------------------------------------------------------------------

/**
 * After December nothing of its year is written by itself. Whoever's contributions of last year would be other rows by now
 * (an exit entered late, a rate replaced) is named until a correction of that December settles them. Their pay is the one released.
 */
function lastYearFlags(ctx: WorkspaceContext, realm: PayrollRealm, month: string): RunFlag[] {
  const year = String(Number(month.slice(0, 4)) - 1);
  const runs = releasedRuns(realm, ctx.workspaceId);
  const ofYear = standingRuns(runs).filter((r) => r.run_kind === 'regular' && r.run_month.startsWith(`${year}-`));
  if (ofYear.length === 0) return [];
  const december = `${year}-12`;
  const run = ofYear.find((r) => r.run_month === december);
  const settling: Pick<UsedPerson, 'employeeId' | 'name'>[] = [];
  if (run === undefined) {
    // Nobody released a December. Whoever is paid in it waits for it like in any open month; the others would wait for nothing.
    const { record } = freshRecord(ctx, realm, { run_month: december, run_kind: 'regular', corrects_run_id: null, reopens_run_id: null }, NO_INPUTS);
    settling.push(...record.people.filter((p) => p.pay.length === 0));
  } else {
    const held = monthAsItStands(realm, ctx.workspaceId, december)!;
    if (held.record.social === undefined) return [];
    const { record: now } = freshRecord(ctx, realm, { run_month: december, run_kind: 'correction', corrects_run_id: run.id, reopens_run_id: null }, newestInputs(ctx, realm, runs, run.id));
    // A wage before the first employment is a question here, not something a correction takes back.
    const values: RunRecord = { ...held.record, corrects: null, statutory: now.statutory, social: now.social ?? held.record.social };
    settling.push(...(now.unsettled ?? []), ...now.people.filter((p) => {
      const paid = { ...p, pay: held.people.get(p.employeeId)?.person.pay ?? [] };
      const { problems, lines } = socialOf(values, paid, linesOfPerson(values, paid));
      return problems.length > 0 || lines.length > 0;
    }));
    // Whose pension fund is a question now that the December as it stands did not ask: a raise for last year entered since.
    const asked = (r: RunRecord): { employeeId: string; name: string }[] => (r.pension === true ? pensionAskedAbout(r) : []);
    // Whoever a correction left out stands as an earlier version of the month asked about them.
    const stood = [...held.people.values()].filter((x) => x.record.pension === true && pensionQuestions(december, x.person, linesOfPerson(x.record, x.person)).length > 0);
    const then = new Set([...asked(held.record), ...stood.map((x) => x.person)].map((p) => p.employeeId));
    settling.push(...asked(now).filter((p) => !then.has(p.employeeId) && !settling.some((s) => s.employeeId === p.employeeId)));
  }
  return settling.length === 0 ? [] : [{ code: 'last_year_not_settled', year, ...(run === undefined ? {} : { runId: run.id }), people: settling.map((p) => ({ employeeId: p.employeeId, name: p.name })) }];
}

/** What the reviewed or released calculation shows, with a flag when the pay or the settings moved on since. */
function calculationNow(ctx: WorkspaceContext, realm: PayrollRealm, draft: DraftRow, calculation: DraftRow): { record: RunRecord; fresh: RunRecord; lines: RunLine[]; flags: RunFlag[] } {
  const record = recordOfRow(calculation);
  const lines = draftLines(realm, ctx.workspaceId, calculation.id);
  const now = freshRecord(ctx, realm, draft, inputsOf(calculation));
  const fresh = withGivenBack(ctx, realm, draft, now.record, lines);
  return { record, fresh, lines, flags: [...runFlags(ctx, realm, record, lines, now.notes, JSON.stringify(fresh) !== calculation.record_json), ...lastYearFlags(ctx, realm, draft.run_month)] };
}

/** `payroll_run_review`: the flags and the three sums; marks the calculation the draft stands on as reviewed. */
export function payrollRunReview(ctx: WorkspaceContext, input: DraftInput): Result {
  const held = salaryAccess(ctx);
  if (held !== null) return held;
  return realmWrite(ctx, 'payroll_run_review', input as unknown as Record<string, unknown>, (realm, audit) => {
    ensureWagetypeSeed(ctx, realm, audit);
    const draft = openDraft(ctx, realm, input);
    if (isResult(draft)) return draft;
    const calculation = calculationOf(draft.steps);
    if (calculation === undefined) return err('run_not_calculated', { draftId: draft.head.draft_id, hint: 'payroll_run_calculate first' });
    const { flags, lines } = calculationNow(ctx, realm, draft.head, calculation);
    const answer = { draftId: draft.head.draft_id, month: draft.head.run_month, kind: draft.head.run_kind, state: 'reviewed', sums: sumsView(sumsOfRow(calculation)!, owedIn(draft.head.run_kind, lines)), flags, realm: realm.kind };
    if (draft.head.step === 'reviewed') return ok({ ...answer, version: draft.head.version, unchanged: true });
    const row = writeStep(ctx, realm, draft.head, { step: 'reviewed', calculated_id: calculation.id });
    audit.record('payroll_run_draft', draft.head.draft_id, 'reviewed');
    return ok({ ...answer, version: row.version });
  });
}

/**
 * Whose contributions would be other rows now than when the run was calculated: another month of the year changed, or an
 * employment, a rate or a request. The pay of the run is the one that was reviewed, whatever was entered since.
 */
function outdated(record: RunRecord, fresh: RunRecord): { employeeId: string; name: string }[] {
  if (record.social === undefined) return [];
  const said = (base: RunRecord, p: UsedPerson | undefined, social: PersonSocial | undefined): string => {
    if (p === undefined || social === undefined) return NOBODY;
    const { problems, lines } = socialOf(base, { ...p, social }, linesOfPerson(base, p));
    return JSON.stringify([problems, lines]);
  };
  const [then, now] = [record, fresh].map((r) => new Map(r.people.map((p) => [p.employeeId, p]))) as [Map<string, UsedPerson>, Map<string, UsedPerson>];
  const values: RunRecord = { ...record, statutory: fresh.statutory };
  const names = new Map([...record.people, ...(record.unsettled ?? []), ...fresh.people, ...(fresh.unsettled ?? [])].map((p) => [p.employeeId, p.name]));
  const left = (r: RunRecord, id: string): boolean => r.unsettled?.some((p) => p.employeeId === id) === true;
  return [...names]
    .filter(([id]) => {
      if (left(record, id) !== left(fresh, id)) return true;
      const [was, is] = [then.get(id), now.get(id)];
      // Who came into the month since has pay nobody reviewed: said as a change of the pay, unless the year is what brought them.
      if (was === undefined) return is !== undefined && is.pay.length === 0 && said(fresh, is, is.social) !== NOBODY;
      return said(record, was, was.social) !== said(values, was, is?.social);
    })
    .map(([employeeId, name]) => ({ employeeId, name }));
}
const NOBODY = JSON.stringify([[], []]);

/** The earlier months of the year with someone of this run in them that nobody released: a figure that can still move. */
function earlierDrafts(ctx: WorkspaceContext, realm: PayrollRealm, record: RunRecord): string[] {
  if (record.social === undefined) return [];
  const year = Number(record.month.slice(0, 4));
  const people = new Set(record.people.filter((p) => p.social?.birthDate != null && liableInYear(record, year, p.social.birthDate)).map((p) => p.employeeId));
  return monthsBetween(`${record.month.slice(0, 4)}-01`, record.month).filter((m) => {
    if (m === record.month) return false;
    const held = monthAsItStands(realm, ctx.workspaceId, m);
    return held !== undefined && !held.released && held.record.people.some((p) => people.has(p.employeeId));
  });
}

// --- release ----------------------------------------------------------------------------------------------------------

/** `payroll_run_release`: a person fixes the reviewed calculation. Live realm only; posts and pays nothing (L7). */
export function payrollRunRelease(ctx: WorkspaceContext, input: DraftInput & { readonly preview?: boolean; readonly givenBackConfirmed?: boolean; readonly reason?: string }): Result {
  const refused = personsDecision(ctx, 'releases a run') ?? liveOnly(ctx) ?? salaryAccess(ctx);
  if (refused !== null) return refused;
  if (input.givenBackConfirmed !== undefined && typeof input.givenBackConfirmed !== 'boolean') return err('invalid_input', { field: 'givenBackConfirmed' });
  if (notText(input.reason)) return err('invalid_input', { field: 'reason', reason: 'a text' });
  // Confirmed is what somebody read, so they say which version that was.
  if (input.givenBackConfirmed === true && input.expectedVersion === undefined) return err('invalid_input', { field: 'expectedVersion', reason: 'the version whose list of contributions given back is confirmed' });
  return realmWrite(
    ctx,
    'payroll_run_release',
    input as unknown as Record<string, unknown>,
    (realm, audit) => {
      // The mode is read again under the write lock: a book switched back since never releases.
      if (realm.kind !== 'live') return notInhouse();
      const draft = openDraft(ctx, realm, input);
      if (isResult(draft)) return draft;
      const { head, steps } = draft;
      const calculation = calculationOf(steps);
      if (head.step !== 'reviewed' || calculation === undefined || head.calculated_id !== calculation.id) {
        return err('run_not_reviewed', { draftId: head.draft_id, state: head.step, hint: 'payroll_run_review the calculation first' });
      }
      if (getSetting<string>(ctx, 'payroll.run_release_by_other') === 'on') {
        const hand = handsOf(steps).find((a) => samePerson(ctx.store, ctx.workspaceId, a, ctx.actor));
        if (hand !== undefined) return err('needs_second_person', { draftId: head.draft_id, setting: 'payroll.run_release_by_other', hint: 'another person releases a run you entered or calculated' });
      }
      const lines = draftLines(realm, ctx.workspaceId, calculation.id);
      if (lines.length === 0) return err('no_rows', { draftId: head.draft_id, reason: 'the run has no line; discard it' });
      const gone = lines.filter((l) => l.referenceMissing).length;
      if (gone > 0) return err('reference_missing', { draftId: head.draft_id, lines: gone, reason: 'a line names a row the book no longer has; correct it and calculate again' });
      const record = recordOfRow(calculation);
      const open = deductionFlags(record, lines).filter((f) => f.blocksRelease === true);
      if (open.length > 0) return err('contributions_incomplete', { draftId: head.draft_id, open: open.map(({ blocksRelease: _b, ...f }) => f), hint: 'enter what is missing and calculate again, or leave these people out of the run' });
      const early = earlierDrafts(ctx, realm, record);
      if (early.length > 0) return err('earlier_month_open', { draftId: head.draft_id, months: early, reason: 'the contributions of this month count on earlier months that are only drafts; release those first' });
      const runs = releasedRuns(realm, ctx.workspaceId);
      if (head.reopens_run_id !== null) {
        const stuck = mayReopen(ctx, realm, runs, runs.find((r) => r.id === head.reopens_run_id)!);
        if (stuck !== null) return stuck;
      }
      if (head.corrects_run_id !== null && standingChain(runs, head.corrects_run_id).length === 0) return replacedBy(runs, head.corrects_run_id);
      const { flags, fresh } = calculationNow(ctx, realm, head, calculation);
      const stale = outdated(record, fresh);
      if (stale.length > 0) return err('contributions_outdated', { draftId: head.draft_id, people: stale, reason: 'what the year of these people owes changed since this calculation; calculate again so it adds up' });
      // The run becomes part of a year that is settled with one set of choices: it was computed with another one.
      if (JSON.stringify(record.social) !== JSON.stringify(fresh.social)) return err('year_choices_changed', { draftId: head.draft_id, year: Number(head.run_month.slice(0, 4)), reason: 'a choice about the contributions of the year changed since this calculation; calculate again' });
      const [was, is] = [record.givenBack ?? [], fresh.givenBack ?? []];
      if (JSON.stringify(was) !== JSON.stringify(is)) {
        const people = new Map([...was, ...is].map((b) => [b.employeeId, b.name]));
        return err('contributions_outdated', { draftId: head.draft_id, people: [...people].map(([employeeId, name]) => ({ employeeId, name })), reason: 'the pension contributions this run gives back changed since this calculation; calculate again' });
      }
      const asks = getSetting<'confirm' | 'reason' | 'show'>(ctx, 'payroll.bvg_given_back');
      const reason = textOrNull(input.reason);
      if (is.length > 0 && asks !== 'show' && (input.givenBackConfirmed !== true || (asks === 'reason' && reason === null))) {
        return err('bvg_given_back_unconfirmed', { draftId: head.draft_id, givenBack: is, setting: 'payroll.bvg_given_back', needs: asks === 'reason' ? ['givenBackConfirmed', 'reason'] : ['givenBackConfirmed'], hint: 'this run gives back pension contributions of released months; look at the list, then release with givenBackConfirmed and expectedVersion' });
      }
      const runId = writeRun(ctx, realm, calculation, head.created_by, lines);
      fixYearChoices(ctx, realm, audit, Number(head.run_month.slice(0, 4)), runId);
      const row = writeStep(ctx, realm, head, { step: 'released', calculated_id: calculation.id, run_id: runId, reason: reason ?? (is.length > 0 && input.givenBackConfirmed === true ? 'givenBackConfirmed' : null) });
      audit.record('payroll_run', runId, 'released');
      return ok({ ...(input.preview === true ? { preview: true } : { runId }), draftId: head.draft_id, version: row.version, month: head.run_month, kind: head.run_kind, state: 'released', sums: sumsView(sumsOfRow(calculation)!, owedIn(head.run_kind, lines)), flags, realm: realm.kind });
    },
    { preview: input.preview === true },
  );
}

// --- correct ----------------------------------------------------------------------------------------------------------

export interface RunCorrectInput extends EditInput {
  readonly runId: string;
  readonly reason?: string;
  readonly preview?: boolean;
  readonly idempotencyKey?: string;
}

/**
 * `payroll_run_correct`: compute a paid run again with the pay as it stands now and keep the difference as a draft of kind
 * `correction`: minus old for every line that changed, plus right. The paid run, its entry and its payment stay as they
 * are. Nothing changed and no question open: `unchanged`, and nothing is written.
 */
export function payrollRunCorrect(ctx: WorkspaceContext, input: RunCorrectInput): Result {
  const refused = personsDecision(ctx, 'corrects a paid run') ?? liveOnly(ctx) ?? salaryAccess(ctx);
  if (refused !== null) return refused;
  const posts = ctx.capabilities.assert('post');
  if (!posts.ok) return posts;
  if (typeof input.runId !== 'string' || input.runId === '') return err('invalid_input', { field: 'runId' });
  const reason = textOrNull(input.reason);
  return realmWrite(
    ctx,
    'payroll_run_correct',
    input as unknown as Record<string, unknown>,
    (realm, audit) => {
      if (realm.kind !== 'live') return notInhouse();
      ensureWagetypeSeed(ctx, realm, audit);
      const runs = releasedRuns(realm, ctx.workspaceId);
      const run = runs.find((r) => r.id === input.runId);
      if (run === undefined) {
        const draft = stepsOf(realm, ctx.workspaceId, input.runId).pop();
        if (draft === undefined) return err('not_found', { field: 'runId' });
        return isOpen(draft) ? err('use_edit', { draftId: draft.draft_id, hint: 'payroll_run_calculate changes a draft' }) : err('invalid_input', { field: 'runId', reason: 'the id of the released run', ...(draft.run_id === null ? {} : { runId: draft.run_id }) });
      }
      if (run.corrects_run_id !== null) return err('invalid_input', { field: 'runId', runId: run.corrects_run_id, reason: 'correct the run of the month again; its earlier corrections count' });
      const state = runStateOf(ctx, realm, runs, run);
      if (state === 'replaced') return replacedBy(runs, run.id);
      if (state !== 'paid' && standingChain(runs, run.id).some((r) => paymentsOf(ctx, r.id).some((p) => p.stands))) return err('month_unpaid', { runId: run.id, hint: 'the payment of this run was taken back while one of a correction stands: payroll_run_pay on this run first' });
      if (state !== 'paid') return err('use_edit', { runId: run.id, state, hint: state === 'released' ? 'nobody was paid yet: payroll_run_create with reopenRunId takes the run back' : 'nobody was paid yet: payroll_run_reverse takes its booking back, then payroll_run_create with reopenRunId the run' });
      const open = openCorrection(ctx, realm, run.id);
      if (open !== undefined) return err('run_draft_exists', { draftId: open.draft_id, month: run.run_month, reason: 'this run has an open correction; change that one or discard it' });
      const takenBack = draftHeads(realm, ctx.workspaceId).find((d) => isOpen(d) && d.reopens_run_id === run.id);
      if (takenBack !== undefined) return err('run_draft_exists', { draftId: takenBack.draft_id, month: run.run_month, reason: 'an open draft takes this run back; discard it first' });
      // What the newest standing version of the month was calculated from, one-off lines included.
      const inputs = readInputs(ctx, realm, run.run_month, input, newestInputs(ctx, realm, runs, run.id));
      if (isResult(inputs)) return inputs;
      const { record } = freshRecord(ctx, realm, { run_month: run.run_month, run_kind: 'correction', corrects_run_id: run.id, reopens_run_id: null }, inputs);
      const settled = record.unsettled === undefined && socialOutcomes(record).every((p) => p.problems.length === 0);
      if (settled && computeRun(record).lines.length === 0) return ok({ corrects: run.id, month: run.run_month, unchanged: true, lines: [], reason: 'the run is right as it is; no correction was made' });
      const created = writeStep(ctx, realm, undefined, { step: 'created', run_month: run.run_month, run_kind: 'correction', corrects_run_id: run.id, inputs_json: JSON.stringify(inputs), reason });
      audit.record('payroll_run_draft', created.draft_id, 'created');
      const answer = calculate(ctx, realm, audit, [created], inputs);
      if (!answer.ok) return answer;
      return ok({ ...answer, corrects: run.id, ...(input.preview === true ? { preview: true } : {}) });
    },
    { preview: input.preview === true },
  );
}

// --- discard ----------------------------------------------------------------------------------------------------------

/** `payroll_run_discard`: close a draft without releasing it. Its versions stay readable; the month is free again. */
export function payrollRunDiscard(ctx: WorkspaceContext, input: DraftInput & { readonly reason?: string }): Result {
  const reason = textOrNull(input.reason);
  return realmWrite(ctx, 'payroll_run_discard', input as unknown as Record<string, unknown>, (realm, audit) => {
    const draft = openDraft(ctx, realm, input);
    if (isResult(draft)) return draft;
    const row = writeStep(ctx, realm, draft.head, { step: 'discarded', reason });
    audit.record('payroll_run_draft', draft.head.draft_id, 'discarded');
    return ok({ draftId: draft.head.draft_id, version: row.version, month: draft.head.run_month, state: 'discarded', realm: realm.kind });
  });
}

// --- read -------------------------------------------------------------------------------------------------------------

/** One draft or run in a list. Without `hr.sensitive` its sums are withheld: in a small company they are a salary. */
function headView(ctx: WorkspaceContext, realm: PayrollRealm, runs: readonly RunRow[], head: DraftRow, steps: readonly DraftRow[], salary: boolean): Record<string, unknown> {
  const run = runs.find((r) => r.id === head.run_id);
  const calculation = calculationOf(steps);
  const sums = run === undefined ? (calculation === undefined ? null : sumsOfRow(calculation)) : sumsOfRow(run);
  const owed = (): number => owedIn(head.run_kind, run === undefined ? draftLines(realm, ctx.workspaceId, calculation!.id) : runLines(realm, ctx.workspaceId, run.id));
  const state = run === undefined ? undefined : runStateOf(ctx, realm, runs, run);
  const warnings = run === undefined ? [] : openWarnings(ctx, realm, runs, run, salary);
  return {
    draftId: head.draft_id,
    ...(run === undefined ? {} : { runId: run.id }),
    month: head.run_month,
    kind: head.run_kind,
    state: state ?? head.step,
    version: head.version,
    ...(sums === null ? {} : { sums: salary ? sumsView(sums, owed()) : null }),
    ...(head.corrects_run_id === null ? {} : { corrects: head.corrects_run_id }),
    ...(head.reopens_run_id === null ? {} : { reopens: head.reopens_run_id }),
    ...postingsView(ctx, run),
    ...(warnings.length === 0 ? {} : { warnings }),
    by: head.created_by,
    at: head.created_at,
  };
}

/** The bookings and the payments of a run; left out where there was never one. */
function postingsView(ctx: WorkspaceContext, run: RunRow | undefined): Record<string, unknown> {
  const postings = run === undefined ? [] : postingsOf(ctx, run.id);
  const payments = run === undefined ? [] : paymentsOf(ctx, run.id);
  return { ...(postings.length === 0 ? {} : { postings }), ...(payments.length === 0 ? {} : { payments }) };
}

/** `list_payroll_runs`: open drafts and released runs by month, newest month first; `all` adds discarded and replaced ones. */
export function listPayrollRuns(ctx: WorkspaceContext, input: { readonly month?: string; readonly year?: number; readonly all?: boolean }): Result {
  if (input.month !== undefined && (typeof input.month !== 'string' || !MONTH.test(input.month))) return err('invalid_input', { field: 'month', reason: 'YYYY-MM' });
  if (input.year !== undefined && (!Number.isInteger(input.year) || input.year < 2000 || input.year > 2100)) return err('invalid_input', { field: 'year' });
  const salary = salaryAccess(ctx) === null;
  return realmRead(ctx, (realm) => {
    if (realm === null) return ok({ runs: [] });
    const runs = releasedRuns(realm, ctx.workspaceId);
    const views = draftHeads(realm, ctx.workspaceId)
      .filter((d) => (input.month === undefined || d.run_month === input.month) && (input.year === undefined || d.run_month.startsWith(`${input.year}-`)))
      .map((d) => headView(ctx, realm, runs, d, stepsOf(realm, ctx.workspaceId, d.draft_id), salary))
      .filter((v) => input.all === true || (v.state !== 'discarded' && v.state !== 'replaced'))
      .sort((a, b) => (String(a.month) < String(b.month) ? 1 : String(a.month) > String(b.month) ? -1 : 0));
    return ok({ runs: views, realm: realm.kind, ...(salary ? {} : { sensitiveRestricted: true }) });
  });
}

/**
 * `payroll_run_get`: one draft or run with its lines, its steps and exactly what it was calculated from (US-Q02.20: pay
 * rows, wage-type versions, statutory rows, settings). `recalculate` runs the same computation over that stored record
 * again and says whether every line is the same; today's settings and catalogue play no part in it.
 */
export function payrollRunGet(ctx: WorkspaceContext, input: { readonly draftId?: string; readonly runId?: string; readonly recalculate?: boolean }): Result {
  const held = salaryAccess(ctx);
  if (held !== null) return held;
  if ((input.draftId === undefined) === (input.runId === undefined)) return err('invalid_input', { field: 'draftId', reason: 'name a draft or a run' });
  return realmRead(ctx, (realm) => {
    const missing = err('not_found', { field: input.runId === undefined ? 'draftId' : 'runId' });
    if (realm === null) return missing;
    const runs = releasedRuns(realm, ctx.workspaceId);
    const run = input.runId === undefined ? undefined : runs.find((r) => r.id === input.runId);
    if (input.runId !== undefined && run === undefined) return missing;
    const steps = stepsOf(realm, ctx.workspaceId, run?.draft_id ?? input.draftId!);
    const head = steps[steps.length - 1];
    if (head === undefined) return missing;
    const released = run ?? runs.find((r) => r.id === head.run_id);
    const calculation = calculationOf(steps);
    const history = steps.map((s) => ({
      version: s.version,
      step: s.step,
      by: s.created_by,
      at: s.created_at,
      ...(s.reason === null ? {} : { reason: s.reason }),
      ...(s.step === 'created' || s.step === 'calculated' ? { inputs: inputsOf(s) } : {}),
      ...(s.step === 'calculated' ? { sums: sumsView(sumsOfRow(s)!, owedIn(s.run_kind, draftLines(realm, ctx.workspaceId, s.id))) } : {}),
    }));
    const base = { ...headView(ctx, realm, runs, head, steps, true), history, keptUntil: keptUntil(ctx, Number(head.run_month.slice(0, 4))), realm: realm.kind };
    if (calculation === undefined) return ok(base);
    const record = recordOfRow(released ?? calculation);
    const lines = released === undefined ? draftLines(realm, ctx.workspaceId, calculation.id) : runLines(realm, ctx.workspaceId, released.id);
    const flags = isOpen(head) ? calculationNow(ctx, realm, head, calculation).flags : closedFlags(ctx, record, lines, inputsOf(calculation));
    // What the month really holds once corrections of it were released: the wage the next month is compared with.
    const corrected = released !== undefined && released.corrects_run_id === null && standingChain(runs, released.id).length > 1 ? standingLines(realm, ctx.workspaceId, runs, released.id) : undefined;
    const facts = lineFacts(ctx, realm, record, corrected === undefined ? lines : [...lines, ...corrected]);
    return ok({
      ...base,
      lines: lines.map(lineView(facts)),
      flags,
      ...(corrected === undefined ? {} : { standing: { lines: corrected.map(lineView(facts)), sums: sumsView(sumsOf(corrected), owedIn(record.kind, corrected)) } }),
      used: usedView(record),
      ...(input.recalculate === true ? { recalculated: recalculated(record, lines, facts) } : {}),
    });
  });
}

/** What a closed run was released with and without, from its own record: nothing of today is read into it. */
const closedFlags = (ctx: WorkspaceContext, record: RunRecord, lines: readonly RunLine[], inputs: RunInputs): RunFlag[] => [
  ...deductionFlags(record, lines),
  ...(record.withoutPay ?? []).map((p) => ({ code: 'person_pay_missing', employeeId: p.employeeId, name: p.name })),
  ...buyInsNotTaken(record, inputs.buyIns).map((b) => buyInLeft(ctx, b)),
  ...inputs.entries.filter((e) => !record.people.some((p) => p.employeeId === e.employeeId)).map((e) => ({ code: 'entry_not_employed', employeeId: e.employeeId, name: bookPerson(ctx, e.employeeId)?.name ?? '', number: e.wagetypeNumber, amountMinor: e.amountMinor })),
];

/** What a calculation read, as it stood. */
function usedView(record: RunRecord): Record<string, unknown> {
  const types = new Map(record.people.flatMap((p) => p.pay).map((p) => [p.wagetype.id, p.wagetype]));
  return {
    prorataBasis: record.prorataBasis,
    rounding: record.rounding,
    ...(record.social === undefined ? {} : { contributions: record.social }),
    wagetypes: [...types.values()].map((w) => ({ wagetypeId: w.id, number: w.number, version: w.version })),
    statutory: record.statutory,
    // Each person's year, month by month, with the rates of their office and fund, and what stood of it: without them no line can be checked.
    ...(record.social === undefined ? {} : { year: record.people.filter((p) => p.social !== undefined).map((p) => ({ employeeId: p.employeeId, referenceMonth: p.social!.referenceMonth, waiver: p.social!.waiver, employments: p.social!.employments, months: p.social!.months, stands: p.social!.stands })) }),
    pay: record.people.flatMap((p) => p.pay.filter((x) => x.origin !== 'entry').map((x) => ({ employeeId: p.employeeId, personPayId: x.sourceId, amountMinor: x.amountMinor }))),
  };
}

/** The stored record computed again, compared with the stored lines line by line. */
function recalculated(record: RunRecord, stored: readonly (RunLine & { readonly id: string })[], facts: LineFacts): Record<string, unknown> {
  const again = computeRun(record);
  const plain = stored.map(({ id: _id, ...l }) => l);
  const same = (a: RunLine | undefined, b: RunLine | undefined): boolean => a !== undefined && b !== undefined && (Object.keys(a) as (keyof RunLine)[]).every((k) => a[k] === b[k]);
  const differences = Array.from({ length: Math.max(plain.length, again.lines.length) }, (_, i) => i).filter((i) => !same(again.lines[i], plain[i]));
  return { identical: differences.length === 0, sums: sumsView(again.sums, owedIn(record.kind, again.lines)), ...(differences.length === 0 ? {} : { differences: differences.map((i) => ({ position: i + 1, recalculated: again.lines[i] === undefined ? null : lineView(facts)(again.lines[i]!) })) }) };
}
