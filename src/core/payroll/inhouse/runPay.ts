/**
 * Lohn L7, US-Q02.7 to .9: THE NET WAGES OF A RUN GO OUT.
 *
 *   payroll_run_pay   the run's net wages through `payrollNetPay`, the one pay step of the book
 *
 * A payment settles the month as booked (`monthBalance.ts`): who gets what follows from the frozen lines, never from the caller. Everything about a transfer (advances, claims,
 * garnishment, split, expenses, the file, the second person) is the pay step's own and the same as for a net-pay list.
 */

import type { WorkspaceContext } from '../../context.js';
import { err, ok } from '../../result.js';
import type { Result } from '../../result.js';
import { getSetting } from '../../settings/settings.js';
import { nextBankDay, parseBankHolidays, payDateFor, payrollNetPay, readReleaseRequest } from '../payout.js';
import type { PayrollNetPayInput } from '../payout.js';
import { todayOf } from '../profile.js';
import { runOfRow } from '../runLinks.js';
import type { NetPaySource } from '../runLinks.js';
import { realmWrite } from './realm.js';
import type { RunLine } from './runCompute.js';
import { mayBook, notInhouse, releasedRun } from './runJournal.js';
import type { RunActInput } from './runJournal.js';
import { leftOutOf, monthBalance, payable, runStateOf } from './monthBalance.js';
import type { PersonPay } from './monthBalance.js';
import { coveringPayment, linkRow, paymentNoteOf, runLines, standingChain, standingRuns } from './runStore.js';
import type { ElsewhereAnswer, PaymentNote } from './runStore.js';
import { shortfallsOf } from './social.js';

export interface RunPayInput extends RunActInput {
  readonly bankAccountId?: string;
  readonly executionDate?: string;
  readonly overrideReason?: string;
  readonly releaseRequestId?: string;
  readonly withdraw?: boolean;
  readonly showSteps?: boolean;
  /** Somebody in the run was paid for the month by something else: take that off, or pay this beside it. Asked, never guessed. */
  readonly alreadyPaid?: Said;
  /**
   * The same payment by payment (its netPayRunId), where they differ. Without `employeeId` for everybody asked about that payment
   * now; with it for that person alone, and only so an answer that was kept without a payment is given anew.
   */
  readonly alreadyPaidEach?: readonly Each[];
}

type Said = ElsewhereAnswer['said'];
type Each = { readonly netPayRunId: string; readonly employeeId?: string; readonly answer: Said };
const isSaid = (v: unknown): v is Said => v === 'deduct' || v === 'beside';

/** What was given in `alreadyPaidEach`, or what is wrong with it. */
function eachOf(given: unknown): readonly Each[] | Result {
  const bad = (reason: string, more: Record<string, unknown> = {}): Result => err('invalid_input', { field: 'alreadyPaidEach', reason, ...more });
  const isEach = (x: unknown): x is Each => {
    if (typeof x !== 'object' || x === null) return false;
    const { netPayRunId, employeeId, answer } = x as Record<string, unknown>;
    return typeof netPayRunId === 'string' && (employeeId === undefined || typeof employeeId === 'string') && isSaid(answer);
  };
  if (given === undefined) return [];
  if (!Array.isArray(given) || !given.every(isEach)) return bad('a list of {netPayRunId, answer: deduct or beside}, with employeeId for one person');
  const twice = given.find((x, i) => given.some((y, j) => j < i && y.netPayRunId === x.netPayRunId && y.employeeId === x.employeeId));
  return twice === undefined ? given : bad('one payment is answered twice', { netPayRunId: twice.netPayRunId });
}

type Listed = { employeeId: string; netMinor: number };

/** The amounts of a payment as the pay step takes them, and what is a claim whatever the settings say. */
function payOf(booked: readonly RunLine[], pays: readonly PersonPay[]): { list: Listed[]; alwaysOwed: NetPaySource['alwaysOwed'] } {
  const alwaysOwed = new Map<string, { amountMinor: number; lineKind: 'negative_net' | 'catchup' }>();
  for (const p of pays.filter((x) => x.alwaysMinor > 0)) {
    const [only, ...more] = shortfallsOf(booked.filter((l) => l.employeeId === p.employeeId));
    const catchup = only?.kind === 'catchup' && more.length === 0 && only.amountMinor === p.alwaysMinor;
    alwaysOwed.set(p.employeeId, { amountMinor: p.alwaysMinor, lineKind: catchup ? 'catchup' : 'negative_net' });
  }
  return { list: pays.map(({ employeeId, netMinor }) => ({ employeeId, netMinor })), alwaysOwed };
}

/** The pay day of the month has passed: the next bank day from today, and why, or nothing. */
function lateDay(ctx: WorkspaceContext, month: string): { payDay: string; executionDate: string } | undefined {
  const holidays = parseBankHolidays(getSetting<string>(ctx, 'payroll.bank_holidays'));
  const payDay = payDateFor(ctx, month);
  if (holidays === null || payDay >= todayOf(ctx)) return undefined;
  return { payDay, executionDate: nextBankDay(todayOf(ctx), holidays, getSetting<string>(ctx, 'payroll.pay_day_calendar') === 'own_list' ? 'own_list' : 'sic') };
}

/** The key the pay step would get stands on another payment already. */
function keyUsed(ctx: WorkspaceContext, key: string): boolean {
  return ['payroll_net_pay_runs', 'payroll_net_pay_requests', 'payroll_net_claim_runs'].some((table) => ctx.store.db.prepare(`SELECT 1 FROM ${table} WHERE workspace_id = ? AND idempotency_key = ?`).get(ctx.workspaceId, key) !== undefined);
}

/** `payroll_run_pay`: without `confirm` what would be paid, and nothing is written; with it one file, one entry, one run row. */
export function payrollRunPay(ctx: WorkspaceContext, input: RunPayInput): Result {
  const refused = mayBook(ctx, input, 'pays a run');
  if (refused !== null) return refused;
  const salary = ctx.capabilities.assert('hr.sensitive');
  if (!salary.ok) return salary;
  const pays = ctx.capabilities.assert('pay');
  if (!pays.ok) return pays;
  if (input.alreadyPaid !== undefined && !isSaid(input.alreadyPaid)) return err('invalid_input', { field: 'alreadyPaid', allowed: ['deduct', 'beside'] });
  const each = eachOf(input.alreadyPaidEach);
  if (!Array.isArray(each)) return each as Result;
  const releasing = input.releaseRequestId !== undefined;
  if (releasing && (input.bankAccountId !== undefined || input.executionDate !== undefined || input.alreadyPaid !== undefined || input.alreadyPaidEach !== undefined)) {
    return err('invalid_input', { field: 'releaseRequestId', reason: 'a prepared payment has its bank account, pay day and amounts already' });
  }
  if (input.withdraw !== undefined && !releasing) return err('invalid_input', { field: 'withdraw', reason: 'names the prepared payment in releaseRequestId' });
  return realmWrite(
    ctx,
    'payroll_run_pay',
    input as unknown as Record<string, unknown>,
    (realm, audit) => {
      // The mode is read again under the write lock, and so is everything that says whether this run may be paid.
      if (realm.kind !== 'live') return notInhouse();
      const found = releasedRun(ctx, realm, input.runId);
      if ('refused' in found) return found.refused;
      const { run, runs } = found;
      const stands = standingRuns(runs).some((r) => r.id === run.id);
      if (!stands && input.withdraw !== true) return err('run_replaced', { runId: run.id, reason: 'another run took the place of this one' });
      const chain = stands ? standingChain(runs, run.corrects_run_id ?? run.id) : [run];
      const regular = chain[0]!;
      const request = releasing ? readReleaseRequest(ctx, input.releaseRequestId!) : undefined;
      const preparedFor = request === undefined ? null : runOfRow(ctx, 'pay_request', request.id);
      if (releasing && !chain.some((r) => r.id === preparedFor)) return err('not_found', { field: 'releaseRequestId', reason: 'no payment of this run was prepared under this id' });
      let m = monthBalance(ctx, realm, chain);
      const covered = coveringPayment(ctx, chain, run);
      const next = m.uncovered.find((r) => r.id !== run.id);
      if (input.withdraw !== true) {
        if (!m.booked.some((r) => r.id === run.id)) return err('run_not_posted', { runId: run.id, reason: 'the run is not booked yet; payroll_run_post books it' });
        if (covered !== undefined && next !== undefined && payable(ctx, m).length > 0) return err('run_already_paid', { runId: run.id, netPayRunId: covered.netPayRunId, entryId: covered.entryId, openRunId: next.id, hint: 'a later run of the month is unpaid: pay that one' });
        if (covered === undefined && run.id !== regular.id && m.uncovered.some((r) => r.id === regular.id)) return err('month_unpaid', { runId: regular.id, month: run.run_month, hint: 'pay the run of the month first; its payment takes the booked corrections along' });
      }
      const prepared = request === undefined ? undefined : paymentNoteOf(ctx, 'pay_request', request.id);
      // A kept answer is turned only where its person is named: an answer about one person says nothing about another.
      const stranger = each.find((x) => !(x.employeeId === undefined ? m.unanswered : [...m.unanswered, ...m.loose]).some((u) => u.paymentId === x.netPayRunId && (x.employeeId ?? u.employeeId) === u.employeeId));
      if (stranger !== undefined) {
        return err('invalid_input', { field: 'alreadyPaidEach', netPayRunId: stranger.netPayRunId, reason: 'nobody is asked about this payment of the month; an answer kept earlier is given anew with the employeeId of its person' });
      }
      const given: readonly Each[] = prepared === undefined ? each : prepared.answers.map((x) => ({ netPayRunId: x.paymentId, employeeId: x.employeeId, answer: x.said }));
      const named = (u: { paymentId: string; employeeId: string }): Said | undefined => given.find((x) => x.netPayRunId === u.paymentId && x.employeeId === u.employeeId)?.answer;
      const saidOf = (u: { paymentId: string; employeeId: string }): Said | undefined =>
        named(u) ?? given.find((x) => x.netPayRunId === u.paymentId && x.employeeId === undefined)?.answer ?? (prepared === undefined ? input.alreadyPaid : undefined);
      const answers: ElsewhereAnswer[] = m.unanswered.flatMap((u) => {
        const said = saidOf(u);
        return said === undefined ? [] : [{ ...u, said }];
      });
      if (prepared === undefined && answers.length < m.unanswered.length) {
        return err('employee_already_paid', {
          runId: run.id,
          employees: m.unanswered.map((u) => ({ employeeId: u.employeeId, netPayRunId: u.paymentId, paidMinor: u.amountMinor, netMinor: m.people.find((p) => p.employeeId === u.employeeId)!.netMinor })),
          field: 'alreadyPaid',
          each: 'alreadyPaidEach',
          allowed: ['deduct', 'beside'],
          hint: 'another payment of this month settled their wage (below zero: recorded what they owe). deduct: that was this wage, only the difference is paid. beside: it was something else, this run is paid in full as well',
        });
      }
      const unanswered = answers.length < m.unanswered.length;
      for (const kept of m.loose) {
        const said = named(kept);
        if (said !== undefined && said !== kept.said) answers.push({ ...kept, said });
      }
      if (answers.length > 0) m = monthBalance(ctx, realm, chain, answers);
      const { list, alwaysOwed } = payOf(m.booked.flatMap((r) => runLines(realm, ctx.workspaceId, r.id)), payable(ctx, m));
      // The first payment of a month is the month's; one that settles what is still open belongs to its last run.
      const payer = chain.find((r) => r.id === preparedFor) ?? (covered === undefined ? run : m.booked.at(-1)!);
      const note: PaymentNote = { settles: m.booked.map((r) => r.id), covers: m.uncovered.map((r) => r.id), answers };
      if (request !== undefined && prepared !== undefined && input.withdraw !== true) {
        const { lines: then } = JSON.parse(request.input_json) as { lines: Listed[] };
        if (list.length > 0 && (unanswered || JSON.stringify([note, list]) !== JSON.stringify([prepared, then]))) {
          return err('release_plan_changed', { releaseRequestId: request.id, hint: 'what the month owes changed since: withdraw this payment and prepare it again' });
        }
      }
      if (input.withdraw !== true && list.length === 0) {
        if (answers.length > 0) {
          // Nothing is left to pay; the answer is kept all the same, so the month reads settled and is not asked about again.
          if (input.confirm === true) {
            linkRow(ctx, realm, run.id, 'answer', ctx.ids.next('payroll_run_answer'), { settles: [], covers: [], answers });
            audit.record('payroll_run', run.id, 'other_payment_answered');
          }
          return ok({ runId: run.id, month: run.run_month, kind: run.run_kind, realm: realm.kind, nothingToPay: true, settledElsewhere: answers, state: runStateOf(ctx, realm, runs, run) });
        }
        if (covered !== undefined) return err('run_already_paid', { runId: run.id, netPayRunId: covered.netPayRunId, entryId: covered.entryId, hint: 'reverse_entry on this entry takes the payment back' });
        const skippedLines = leftOutOf(ctx, m).map((p) => ({ employeeId: p.employeeId, netMinor: -p.amountMinor, reason: 'negative_net' }));
        return err('no_rows', { runId: run.id, reason: 'nobody in this month is to be paid anything', ...(skippedLines.length > 0 ? { skippedLines, setting: 'payroll.negative_net' } : {}) });
      }
      const source: NetPaySource = { runId: payer.id, month: run.run_month, kind: payer.run_kind === 'correction' ? 'correction' : 'regular', alwaysOwed };
      const late = releasing || input.executionDate !== undefined ? undefined : lateDay(ctx, run.run_month);
      const call: PayrollNetPayInput = {
        runMonth: run.run_month,
        bankAccountId: request?.bank_account_id ?? (input.bankAccountId as string),
        ...(releasing ? { releaseRequestId: input.releaseRequestId, ...(input.withdraw === undefined ? {} : { withdraw: input.withdraw }) } : { lines: list }),
        ...(late === undefined
          ? { ...(input.executionDate === undefined ? {} : { executionDate: input.executionDate }), ...(input.overrideReason === undefined ? {} : { overrideReason: input.overrideReason }) }
          : { executionDate: late.executionDate, overrideReason: `Zahltag ${late.payDay.split('-').reverse().join('.')} vorbei` }),
        ...(input.showSteps === undefined ? {} : { showSteps: input.showSteps }),
        confirm: input.confirm === true,
        idempotencyKey: JSON.stringify(['payroll_run_pay', input.idempotencyKey]),
      };
      if (input.confirm === true && keyUsed(ctx, call.idempotencyKey!)) return err('idempotency_key_conflict', { field: 'idempotencyKey', hint: 'another payment was sent with this key: send a fresh one' });
      const answer = ctx.store.innerWrite('payroll_run_pay', () => payrollNetPay(ctx, call, source));
      if (!answer.ok) return answer;
      // The file is read with its own right (painFileId); it does not travel in this answer.
      const { runId: netPayRunId, xmlBase64: _file, ...rest } = answer as unknown as Record<string, unknown>;
      const plan = input.withdraw === true ? undefined : ((rest.run ?? rest.preview) as { executionDate: string });
      if (releasing && plan !== undefined && plan.executionDate < todayOf(ctx)) {
        rest.warnings = [...((rest.warnings as unknown[] | undefined) ?? []), { code: 'pay_day_passed', executionDate: plan.executionDate, hint: 'the payment was prepared for a day gone: withdraw it and prepare it again for a new one, or set the day in e-banking' }];
      }
      const view = { ...rest, runId: run.id, month: run.run_month, kind: run.run_kind, realm: realm.kind, ...(late === undefined ? {} : { late }) };
      if (input.confirm !== true) return ok(view);
      if (input.withdraw === true) return ok({ ...view, state: runStateOf(ctx, realm, runs, run) });
      if (netPayRunId === undefined) {
        linkRow(ctx, realm, payer.id, 'pay_request', rest.releaseRequestId as string, note);
        audit.record('payroll_run', run.id, 'payment_prepared');
        return ok({ ...view, state: runStateOf(ctx, realm, runs, run) });
      }
      linkRow(ctx, realm, payer.id, 'pay', netPayRunId as string, note);
      audit.record('payroll_run', payer.id, 'paid');
      if (answers.some((x) => x.said === 'beside')) audit.record('payroll_run', payer.id, 'paid_beside_another_payment');
      return ok({ ...view, netPayRunId, state: 'paid' });
    },
    { preview: input.confirm !== true },
  );
}
