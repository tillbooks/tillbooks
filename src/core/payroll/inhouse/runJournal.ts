/**
 * Lohn L7, US-Q01.12 to .14 and US-Q04.36: A RELEASED RUN IN THE LEDGER.
 *
 *   payroll_run_post      the run's lines as one wage journal, through `wageJournalPost` (the only door)
 *   payroll_run_reverse   take that journal back while nobody was paid, through `wageJournalReverse`
 *
 * The journal names accounts, wage types and contributions, never a person and never a typed word: who earned what stays in
 * the run. Debit: the wage per wage type, the employer's share per contribution. Credit: the liability to the insurers,
 * both shares, and the net wages on the clearing account the pay step debits.
 */

import { isGovernedSeat } from '../../access/capability.js';
import type { WorkspaceContext } from '../../context.js';
import { err, ok } from '../../result.js';
import type { Result } from '../../result.js';
import { getSetting } from '../../settings/settings.js';
import { isCalendarDay } from '../../time/day.js';
import { payrollGlDetail, summaryLines } from '../glDetail.js';
import { wageJournalPost } from '../handoff.js';
import type { WageJournalLineInput } from '../handoff.js';
import { wageJournalReverse } from '../reverse.js';
import { linkedRows } from '../runLinks.js';
import { payrollModeOf, realmWrite } from './realm.js';
import type { PayrollRealm } from './realm.js';
import { isInsuranceCode } from './insurance.js';
import { isPensionCode } from './pension.js';
import { roundPayroll } from './round.js';
import { isContribution, sumsOf } from './runCompute.js';
import type { RunLine, RunRecord } from './runCompute.js';
import { lastDayOf } from './runRecord.js';
import { isPosted, linkRow, listSettled, postingsOf, releasedRuns, runLines, settledWith, standingChain, standingRuns, stepsOf } from './runStore.js';
import type { RunRow } from './runStore.js';
import { textOrNull } from './versions.js';

/** Where a company books the parts of a run. Every key is an account number of its chart. */
const ACCOUNT_KEYS = {
  ahv: 'payroll.ahv_cost_account',
  admin: 'payroll.admin_cost_account',
  fak: 'payroll.fak_cost_account',
  bvg: 'payroll.bvg_cost_account',
  uvg: 'payroll.uvg_cost_account',
  ktg: 'payroll.ktg_cost_account',
  rounding: 'payroll.rounding_account',
  liability: 'payroll.social_liability_account',
  net: 'payroll.net_pay_account',
  inKind: 'payroll.in_kind_counter_account',
} as const;
type Booked = keyof typeof ACCOUNT_KEYS;

/** The account an employer's contribution is a cost on, by the first word of its code. */
const COST_OF: Readonly<Record<string, Booked>> = {
  ahv: 'ahv', alv: 'ahv', admin: 'admin', fak: 'fak', fak_levy: 'fak', bu: 'uvg', nbu: 'uvg', nbu_late: 'uvg', uvgz: 'uvg', ktg: 'ktg', bvg: 'bvg', bvg_buyin: 'bvg',
};

/** One line of the journal before it is given to the door: a positive amount is a debit. */
export interface JournalLine {
  readonly booked: Booked | 'wage';
  readonly accountNumber: string;
  readonly text: string;
  readonly costCenterId: string | null;
  readonly projectId: string | null;
  readonly amountMinor: number;
}

/**
 * US-Q02.11: an insurer bills its rate on the total wage, not the sum of the rounded lines. Per contract and kind
 * (each levy of a family fund, and each work year billed late, is one): the exact sum of rate times base over both sides,
 * rounded once to 5 Rappen, less the lines. A pension fund bills person by person.
 */
export function insurerRounding(lines: readonly RunLine[]): number {
  const kinds = new Map<string, { num: bigint; den: bigint; linesMinor: number }>();
  for (const l of lines) {
    if (!isContribution(l) || isPensionCode(l.sourceId!)) continue;
    // The premium the company takes over for an accident cover of its people is billed with theirs.
    const code = l.sourceId!.replace(/^nbu_late:/, 'nbu:');
    // An accident or sick pay insurer's code names the group a person is in (its third part): one bill for all its groups.
    const kind = isInsuranceCode(code) ? code.split(':').filter((_, i) => i !== 2).join(':') : code;
    const sum = kinds.get(kind) ?? { num: 0n, den: 1n, linesMinor: 0 };
    const den = BigInt(l.shareDen!);
    kinds.set(kind, {
      num: sum.num * den + BigInt(l.rateMinor!) * BigInt(l.shareNum!) * sum.den,
      den: sum.den * den,
      linesMinor: sum.linesMinor + (l.origin === 'employer' ? l.amountMinor : -l.amountMinor),
    });
  }
  return [...kinds.values()].reduce((n, k) => n + roundPayroll(k.num, k.den, 'five_rappen') - k.linesMinor, 0);
}

/** The wage types of a run by number, as it was computed with them; a line taken back may name one of an earlier run. */
const typeNames = (records: readonly RunRecord[]): Map<string, string> => new Map(records.flatMap((r) => r.people).flatMap((p) => p.pay).map((p) => [p.wagetype.number, p.wagetype.name]));

/** The journal of a run: what is the same account, text, cost centre and project is one line; it always balances. */
export function journalLines(lines: readonly RunLine[], records: readonly RunRecord[], accounts: Readonly<Record<Booked, string>>): JournalLine[] {
  const names = typeNames(records);
  const all: JournalLine[] = [];
  const none = { costCenterId: null, projectId: null };
  for (const l of lines) {
    if (isContribution(l)) {
      const owed = l.origin === 'employer' ? l.amountMinor : -l.amountMinor;
      // The code of a levy is typed by a person; everything else is a word of the program.
      const text = l.sourceId!.startsWith('fak_levy:') ? 'Abgabe FAK' : (l.label ?? '');
      const cost = COST_OF[l.sourceId!.split(':')[0]!]!;
      if (l.origin === 'employer') all.push({ booked: cost, accountNumber: accounts[cost], text, costCenterId: l.costCenterId, projectId: l.projectId, amountMinor: owed });
      all.push({ booked: 'liability', accountNumber: accounts.liability, text, ...none, amountMinor: -owed });
      continue;
    }
    // A wage in kind moves no money: it is a line only where the company names the account it stands against.
    if (l.lineKind === 'in_kind' && accounts.inKind === '') continue;
    const text = l.wagetypeNumber === null ? '' : (names.get(l.wagetypeNumber) ?? `Lohnart ${l.wagetypeNumber}`);
    all.push({ booked: 'wage', accountNumber: l.accountNumber!, text, costCenterId: l.costCenterId, projectId: l.projectId, amountMinor: l.amountMinor });
    if (l.lineKind === 'in_kind') all.push({ booked: 'inKind', accountNumber: accounts.inKind, text, ...none, amountMinor: -l.amountMinor });
  }
  const rounding = insurerRounding(lines);
  all.push({ booked: 'rounding', accountNumber: accounts.rounding, text: 'Rundung', ...none, amountMinor: rounding });
  all.push({ booked: 'liability', accountNumber: accounts.liability, text: 'Rundung', ...none, amountMinor: -rounding });
  all.push({ booked: 'net', accountNumber: accounts.net, text: 'Nettolöhne', ...none, amountMinor: -sumsOf(lines).netMinor });
  const merged = new Map<string, JournalLine>();
  for (const l of all) {
    const key = JSON.stringify([l.booked, l.accountNumber, l.text, l.costCenterId, l.projectId]);
    merged.set(key, { ...l, amountMinor: (merged.get(key)?.amountMinor ?? 0) + l.amountMinor });
  }
  return [...merged.values()].filter((l) => l.amountMinor !== 0);
}

/** The lines as the door takes them, or the account the chart does not have. */
function doorLines(ctx: WorkspaceContext, lines: readonly JournalLine[]): WageJournalLineInput[] | Result {
  const read = (sql: string, id: string): Record<string, string> | undefined => ctx.store.db.prepare(sql).get(ctx.workspaceId, id) as Record<string, string> | undefined;
  const out: WageJournalLineInput[] = [];
  for (const l of lines) {
    const account = read('SELECT type FROM account WHERE workspace_id = ? AND number = ?', l.accountNumber);
    if (account === undefined) return err('account_unmapped', { accountNumber: l.accountNumber, text: l.text, ...(l.booked === 'wage' ? { hint: 'the wage type names an account the chart does not have' } : { setting: ACCOUNT_KEYS[l.booked], hint: 'open the account (create_account) or name yours in the setting' }) });
    // A cost centre belongs to a cost: a wage type booked on a balance account (a family allowance) carries none.
    const cost = account.type === 'expense' || account.type === 'income';
    const costCenter = l.costCenterId === null || !cost ? undefined : read('SELECT code FROM cost_center WHERE workspace_id = ? AND id = ?', l.costCenterId)?.code;
    const project = l.projectId === null ? undefined : read('SELECT code FROM project WHERE workspace_id = ? AND id = ?', l.projectId)?.code;
    out.push({
      accountNumber: l.accountNumber,
      ...(l.amountMinor > 0 ? { debitMinor: l.amountMinor } : { creditMinor: -l.amountMinor }),
      description: l.text,
      ...(costCenter === undefined ? {} : { costCenter }),
      ...(project === undefined ? {} : { project }),
    });
  }
  return out;
}

/** What booking this run would give the door, by the accounts and settings of today. No line: nothing to book. */
function bookingOf(ctx: WorkspaceContext, realm: PayrollRealm, chain: readonly RunRow[], run: RunRow): WageJournalLineInput[] | Result {
  const setting = Object.fromEntries(Object.entries(ACCOUNT_KEYS).map(([part, key]) => [part, String(getSetting<string>(ctx, key)).trim()])) as Record<Booked, string>;
  const records = chain.map((r) => JSON.parse(r.record_json) as RunRecord);
  const lines = doorLines(ctx, journalLines(runLines(realm, ctx.workspaceId, run.id), records, setting));
  if (!Array.isArray(lines) || payrollGlDetail(ctx) !== 'summary') return lines;
  // One line per account and cost centre: a bonus that becomes another wage type on the same account leaves none.
  const netted = summaryLines(lines.map((l) => ({ accountId: l.accountNumber!, accountNumber: l.accountNumber!, debitMinor: l.debitMinor ?? 0, creditMinor: l.creditMinor ?? 0, costCenterId: l.costCenter ?? null, costCenter: null })));
  return netted.length === 0 ? [] : lines;
}

/** Whether a run is still to be booked. One that comes to nothing on every account (a bonus moved to the right person) never is. */
export function awaitsBooking(ctx: WorkspaceContext, realm: PayrollRealm, chain: readonly RunRow[], run: RunRow): boolean {
  const lines = isPosted(ctx, run.id) ? [] : bookingOf(ctx, realm, chain, run);
  return !Array.isArray(lines) || lines.length > 0;
}

export interface RunActInput {
  readonly runId: string;
  readonly confirm?: boolean;
  readonly idempotencyKey?: string;
}

/** Who may book a run and in which book, before anything is read. */
export function mayBook(ctx: WorkspaceContext, input: RunActInput, what: string): Result | null {
  if (isGovernedSeat(ctx.store, ctx.actor)) return err('person_only', { reason: `a person ${what}, never an agent` });
  const mode = payrollModeOf(ctx);
  if (mode === 'off') return err('payroll_mode_off', { reason: 'payroll is switched off for this book' });
  if (mode !== 'inhouse') return notInhouse();
  const posts = ctx.capabilities.assert('post');
  if (!posts.ok) return posts;
  if (input.confirm !== undefined && typeof input.confirm !== 'boolean') return err('invalid_input', { field: 'confirm' });
  return typeof input.runId === 'string' && input.runId !== '' ? null : err('invalid_input', { field: 'runId' });
}
export const notInhouse = (): Result => err('payroll_mode_not_inhouse', { reason: 'the payroll of this book still comes from your provider; a run computed here is a trial and is not booked' });

/** The released run a call names and every released run, or why it cannot be booked. */
export function releasedRun(ctx: WorkspaceContext, realm: PayrollRealm, runId: string): { run: RunRow; runs: RunRow[] } | { refused: Result } {
  const runs = releasedRuns(realm, ctx.workspaceId);
  const run = runs.find((r) => r.id === runId);
  if (run !== undefined) return { run, runs };
  const draft = stepsOf(realm, ctx.workspaceId, runId).pop();
  if (draft === undefined) return { refused: err('not_found', { field: 'runId' }) };
  return { refused: draft.run_id !== null ? err('invalid_input', { field: 'runId', reason: 'the id of the released run', runId: draft.run_id }) : err('run_not_reviewed', { draftId: runId, state: draft.step, hint: 'review and release the draft first' }) };
}

export interface RunPostInput extends RunActInput {
  readonly entryDate?: string;
}

/**
 * `payroll_run_post`: without `confirm` the lines that would be booked, and nothing is written; with it, one entry. Dated the
 * last day of the run's month unless another day is given.
 */
export function payrollRunPost(ctx: WorkspaceContext, input: RunPostInput): Result {
  const refused = mayBook(ctx, input, 'books a run');
  if (refused !== null) return refused;
  // The lines of a small company are its people's wages, as in the run itself (R-L50).
  const salary = ctx.capabilities.assert('hr.sensitive');
  if (!salary.ok) return salary;
  if (input.entryDate !== undefined && (typeof input.entryDate !== 'string' || !isCalendarDay(input.entryDate))) return err('invalid_input', { field: 'entryDate', reason: 'YYYY-MM-DD' });
  return realmWrite(
    ctx,
    'payroll_run_post',
    input as unknown as Record<string, unknown>,
    (realm, audit) => {
      // The mode is read again under the write lock.
      if (realm.kind !== 'live') return notInhouse();
      const found = releasedRun(ctx, realm, input.runId);
      if ('refused' in found) return found.refused;
      const { run, runs } = found;
      if (!standingRuns(runs).some((r) => r.id === run.id)) return err('run_replaced', { runId: run.id, reason: 'another run took the place of this one' });
      const posted = postingsOf(ctx, run.id).find((p) => p.reversalEntryId === null);
      if (posted !== undefined) return err('run_already_posted', { runId: run.id, wageJournalPostId: posted.wageJournalPostId, postedEntryId: posted.postedEntryId, hint: 'payroll_run_reverse takes it back while nobody was paid' });
      // A correction is a difference to what stands before it: the run and its earlier corrections are in the ledger first.
      const chain = standingChain(runs, run.corrects_run_id ?? run.id);
      const missing = chain.slice(0, chain.findIndex((r) => r.id === run.id)).find((r) => awaitsBooking(ctx, realm, chain, r));
      if (missing !== undefined) return err('run_not_posted', { runId: missing.id, reason: 'the run this correction belongs to, or an earlier correction of it, is not booked; book that one first' });
      const lines = bookingOf(ctx, realm, chain, run);
      if (!Array.isArray(lines)) return lines;
      if (lines.length === 0) return err('no_rows', { runId: run.id, reason: 'the run comes to nothing on every account', hint: 'nothing is to be booked; a later correction can be booked without it' });
      const journal = {
        lines,
        entryDate: input.entryDate ?? lastDayOf(run.run_month),
        description: `Lohnlauf ${run.run_month.slice(5)}/${run.run_month.slice(0, 4)}${run.run_kind === 'correction' ? ' Korrektur' : ''}`,
        runKind: run.run_kind,
        confirm: input.confirm === true,
        idempotencyKey: JSON.stringify(['payroll_run_post', run.id, linkedRows(ctx, run.id, 'journal').length]),
      };
      const booked = ctx.store.innerWrite('payroll_run_post', () => wageJournalPost(ctx, journal, { runId: run.id, month: run.run_month }));
      if (!booked.ok) return booked;
      const answer = { runId: run.id, month: run.run_month, kind: run.run_kind, realm: realm.kind };
      if (input.confirm !== true) return ok({ ...booked, ...answer });
      linkRow(ctx, realm, run.id, 'journal', booked.wageJournalPostId as string);
      audit.record('payroll_run', run.id, 'posted');
      return ok({ ...booked, ...answer, state: 'posted' });
    },
    { preview: input.confirm !== true },
  );
}

export interface RunReverseInput extends RunActInput {
  readonly reason?: string;
}

/** `payroll_run_reverse`: the journal of a run nobody was paid from is taken back; the run may then be booked again or reopened. */
export function payrollRunReverse(ctx: WorkspaceContext, input: RunReverseInput): Result {
  const refused = mayBook(ctx, input, 'takes back a booked run');
  if (refused !== null) return refused;
  const reason = textOrNull(input.reason);
  return realmWrite(ctx, 'payroll_run_reverse', input as unknown as Record<string, unknown>, (realm, audit) => {
    if (realm.kind !== 'live') return notInhouse();
    const found = releasedRun(ctx, realm, input.runId);
    if ('refused' in found) return found.refused;
    const { run, runs } = found;
    const posted = postingsOf(ctx, run.id).find((p) => p.reversalEntryId === null);
    const chain = standingChain(runs, run.corrects_run_id ?? run.id);
    if (standingRuns(runs).some((r) => r.id === run.id) && (settledWith(ctx, chain, run) || (run.run_kind === 'regular' && listSettled(ctx, chain)))) {
      return err('run_already_paid', { runId: run.id, month: run.run_month, hint: 'payroll_run_correct corrects a paid run' });
    }
    if (posted === undefined) return err('run_not_posted', { runId: run.id, reason: 'no booking of this run stands' });
    const later = chain.slice(chain.findIndex((r) => r.id === run.id) + 1).reverse().find((r) => settledWith(ctx, chain, r) || isPosted(ctx, r.id));
    if (later !== undefined && settledWith(ctx, chain, later)) return err('run_already_paid', { runId: later.id, reason: 'a later correction of this month was paid' });
    if (later !== undefined) return err('run_already_posted', { runId: later.id, reason: 'a later correction is booked; take that booking back first' });
    const back = { wageJournalPostId: posted.wageJournalPostId, ...(reason === null ? {} : { reason }), idempotencyKey: JSON.stringify(['payroll_run_reverse', posted.wageJournalPostId]) };
    const reversed = ctx.store.innerWrite('payroll_run_reverse', () => wageJournalReverse(ctx, back, { runId: run.id, month: run.run_month }));
    if (!reversed.ok) return reversed;
    audit.record('payroll_run', run.id, 'posting_reversed');
    return ok({ ...reversed, runId: run.id, month: run.run_month, kind: run.run_kind, state: 'released', realm: realm.kind });
  });
}
