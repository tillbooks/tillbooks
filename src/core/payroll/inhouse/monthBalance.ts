/**
 * Lohn L7, US-Q02.7 to .9: WHAT A MONTH OWES EACH PERSON (docs/planning/lane-rulings/lohn-l7/DESIGN-2.md).
 *
 * A payment settles the month as booked: a person gets the nets of its booked runs less what they have. Which run was paid when,
 * taken back or paid again is not asked, so no order of payments can change a figure. Derived at every read, never stored.
 */

import type { WorkspaceContext } from '../../context.js';
import { isLiveNow } from '../../ledger/reversalChain.js';
import { getSetting } from '../../settings/settings.js';
import { linkedRows, runOfRow } from '../runLinks.js';
import { settledWages } from '../settledWages.js';
import type { PayrollRealm } from './realm.js';
import { netOf } from './runCompute.js';
import type { RunRecord } from './runCompute.js';
import { awaitsBooking } from './runJournal.js';
import { coveringPayment, isPosted, listSettled, paymentNoteOf, paymentsOf, paymentsOfMonth, runLines, settledWith, standingChain, standingRuns } from './runStore.js';
import type { ElsewhereAnswer, RunRow, RunState } from './runStore.js';
import { shortfallsOf } from './social.js';

/** One person in the month: above zero they are owed, below zero they owe. */
export interface PersonBalance {
  readonly employeeId: string;
  readonly netMinor: number;
  readonly dueMinor: number;
  /** Of what they owe: a shortfall kept as a negative net that nobody charged them, `payroll.negative_net` decides about it. */
  readonly bySettingMinor: number;
  /** They have a line in a run no payment covers yet: the setting acts on it; an older rest is only named. */
  readonly fresh: boolean;
}

export interface MonthBalance {
  /** The runs of the month that are booked (or come to nothing on every account), in order. */
  readonly booked: readonly RunRow[];
  readonly uncovered: readonly RunRow[];
  readonly people: readonly PersonBalance[];
  /** Payments of the month that belong to none of its runs and that nobody said anything about yet. */
  readonly unanswered: readonly Omit<ElsewhereAnswer, 'said'>[];
  /** Answers no payment of a run was made with: they may be given anew, by the payment's id. */
  readonly loose: readonly ElsewhereAnswer[];
  /** Own entries against a rest that fit nobody. */
  readonly unmatchedMinor: number;
}

/** What was booked by hand against the clearing account under this run's reference, less what was taken back: by who is named after it, '' for nobody. */
function clearedUnder(ctx: WorkspaceContext, runId: string): Map<string, number> {
  const rows = ctx.store.db
    .prepare(
      `SELECT e.id, e.ref, SUM(l.credit_minor - l.debit_minor) AS n FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND (e.ref = ? OR substr(e.ref, 1, ?) = ?) AND e.status = 'posted' AND e.reverses_entry_id IS NULL AND a.workspace_id = e.workspace_id AND a.number = ? GROUP BY e.id`,
    )
    .all(ctx.workspaceId, runId, runId.length + 1, `${runId}/`, getSetting<string>(ctx, 'payroll.net_pay_account')) as { id: string; ref: string; n: number }[];
  const out = new Map<string, number>();
  for (const r of rows.filter((x) => isLiveNow(ctx, x.id))) {
    const who = r.ref.slice(runId.length + 1);
    out.set(who, (out.get(who) ?? 0) + r.n);
  }
  return out;
}

const sum = (amounts: Iterable<number>): number => [...amounts].reduce((n, a) => n + a, 0);

/** The month of a run and its corrections (`chain`). `answers`: what is said now about payments nobody was asked about before. */
export function monthBalance(ctx: WorkspaceContext, realm: PayrollRealm, chain: readonly RunRow[], answers: readonly ElsewhereAnswer[] = []): MonthBalance {
  const regular = chain[0]!;
  const waits = chain.findIndex((r) => awaitsBooking(ctx, realm, chain, r));
  const booked = waits === -1 ? chain : chain.slice(0, waits);
  const uncovered = booked.filter((r) => coveringPayment(ctx, chain, r) === undefined);
  const linesOf = booked.map((r) => runLines(realm, ctx.workspaceId, r.id));
  const ids = [...new Set(linesOf.flat().map((l) => l.employeeId))];

  const standing = paymentsOfMonth(ctx, chain).filter((p) => p.stands);
  const own = new Set(standing.map((p) => p.netPayRunId));
  // What is said now counts, then the answer a payment was made with, then one that stands alone; the newest of each.
  const alone = linkedRows(ctx, chain.map((r) => r.id), 'answer').reverse().flatMap((id) => paymentNoteOf(ctx, 'answer', id).answers);
  const made = [...standing].reverse().flatMap((p) => paymentNoteOf(ctx, 'pay', p.netPayRunId).answers);
  const said = [...answers, ...made, ...alone];
  const saidOf = (paymentId: string, employeeId: string): ElsewhereAnswer | undefined => said.find((a) => a.paymentId === paymentId && a.employeeId === employeeId);
  const inChain = new Set(chain.map((r) => r.id));
  const got = new Map<string, number>();
  const unanswered: Omit<ElsewhereAnswer, 'said'>[] = [];
  const loose: ElsewhereAnswer[] = [];
  for (const w of settledWages(ctx, { runMonth: regular.run_month })) {
    const answer = saidOf(w.runId, w.employeeId);
    if (answer !== undefined && alone.includes(answer)) loose.push({ ...answer, amountMinor: w.netMinor });
    if (own.has(w.runId) || answer?.said === 'deduct') got.set(w.employeeId, (got.get(w.employeeId) ?? 0) + w.netMinor);
    else if (answer === undefined && w.netMinor !== 0 && ids.includes(w.employeeId) && !inChain.has(runOfRow(ctx, 'pay', w.runId) ?? '')) unanswered.push({ paymentId: w.runId, employeeId: w.employeeId, amountMinor: w.netMinor });
  }

  // How far below zero a caught-up contribution took each person after the first runs of the month, where one of them was computed
  // with `payroll.catchup_shortfall = as_negative_net`; whichever run brought it.
  const asNegativeNet = booked.map((r) => (JSON.parse(r.record_json) as RunRecord).social?.catchupShortfall === 'as_negative_net');
  const kept = (first: number, employeeId: string): number =>
    asNegativeNet.slice(0, first).includes(true) ? sum(shortfallsOf(linesOf.slice(0, first).flat().filter((l) => l.employeeId === employeeId)).filter((s) => s.kind === 'catchup' || s.catchupAsNegativeNet).map((s) => s.amountMinor)) : 0;
  const rest = new Map(ids.map((id) => [id, Math.max(0, ...booked.map((_r, i) => kept(i + 1, id)))]));
  const cleared = new Map(ids.map((id) => [id, 0]));
  let unmatchedMinor = 0;
  const clear = (employeeId: string, amountMinor: number): void => {
    const counts = Math.min(amountMinor, rest.get(employeeId)!);
    rest.set(employeeId, rest.get(employeeId)! - counts);
    cleared.set(employeeId, cleared.get(employeeId)! + counts);
    unmatchedMinor += amountMinor - counts;
  };
  // An entry counts for the person it names under the month's own run. One with a run's id alone names nobody, and whose it is
  // cannot be told for good: others may fall below zero later.
  for (const r of chain) {
    for (const [who, amountMinor] of clearedUnder(ctx, r.id)) {
      if (amountMinor <= 0) continue;
      if (r.id === regular.id && ids.includes(who)) clear(who, amountMinor);
      else unmatchedMinor += amountMinor;
    }
  }

  const fresh = new Set(booked.flatMap((r, i) => (uncovered.includes(r) ? linesOf[i]!.map((l) => l.employeeId) : [])));
  const people = ids.map((employeeId): PersonBalance => {
    const netMinor = sum(linesOf.map((lines) => netOf(lines, employeeId)));
    const has = got.get(employeeId) ?? 0;
    const month = netMinor + cleared.get(employeeId)!;
    const shortfall = kept(booked.length, employeeId);
    // Of a claim recorded already, what goes beyond the shortfall was for something else.
    const otherwise = Math.max(0, -netMinor - shortfall);
    const uncharged = Math.max(0, Math.min(shortfall, -month) - Math.max(0, -has - otherwise));
    const dueMinor = month - has;
    return { employeeId, netMinor, dueMinor, bySettingMinor: Math.min(uncharged, Math.max(0, -dueMinor)), fresh: fresh.has(employeeId) };
  });
  return { booked, uncovered, people, unanswered, loose, unmatchedMinor };
}

/** What a payment of the month would hand over or record now, person by person; `alwaysMinor`: owed whatever the setting says. */
export interface PersonPay {
  readonly employeeId: string;
  readonly netMinor: number;
  readonly alwaysMinor: number;
}

export function payable(ctx: WorkspaceContext, m: MonthBalance): PersonPay[] {
  const leftOut = getSetting<string>(ctx, 'payroll.negative_net') === 'skip';
  const wagesOpen = m.uncovered.some((r) => r.run_kind === 'regular');
  return m.people.flatMap((p): PersonPay[] => {
    // A wage of zero is one; nothing left of a wage is none.
    if (p.dueMinor === 0) return wagesOpen && p.netMinor === 0 && p.fresh ? [{ employeeId: p.employeeId, netMinor: 0, alwaysMinor: 0 }] : [];
    const alwaysMinor = Math.max(0, -p.dueMinor - p.bySettingMinor);
    const netMinor = p.dueMinor < 0 && (!p.fresh || leftOut) ? -alwaysMinor : p.dueMinor;
    return netMinor === 0 ? [] : [{ employeeId: p.employeeId, netMinor, alwaysMinor }];
  });
}

/** Who has a rest the setting leaves out of a payment made now. */
export const leftOutOf = (ctx: WorkspaceContext, m: MonthBalance): { employeeId: string; amountMinor: number }[] =>
  m.people.filter((p) => p.bySettingMinor > 0 && (!p.fresh || getSetting<string>(ctx, 'payroll.negative_net') === 'skip')).map((p) => ({ employeeId: p.employeeId, amountMinor: p.bySettingMinor }));

/**
 * Where a released run stands. `posted`: a booking of this very run stands; a wage journal from a provider file is none.
 * `paid`: a payment that stands covers it, or it is booked and nobody is due anything. The run of a month is paid as well once a
 * net-pay list settled the month for somebody in it; such a list says nothing about a correction.
 */
export function runStateOf(ctx: WorkspaceContext, realm: PayrollRealm, runs: readonly RunRow[], run: RunRow): RunState {
  if (!standingRuns(runs).some((r) => r.id === run.id)) return 'replaced';
  const chain = standingChain(runs, run.corrects_run_id ?? run.id);
  if (coveringPayment(ctx, chain, run) !== undefined || (run.run_kind === 'regular' && listSettled(ctx, chain))) return 'paid';
  if (!isPosted(ctx, run.id)) return 'released';
  const m = monthBalance(ctx, realm, chain);
  return m.booked.some((r) => r.id === run.id) && payable(ctx, m).length === 0 ? 'paid' : 'posted';
}

/** What a month leaves open, on its own run; without `salary` no person and no amount is named. */
export function openWarnings(ctx: WorkspaceContext, realm: PayrollRealm, runs: readonly RunRow[], run: RunRow, salary: boolean): Record<string, unknown>[] {
  if (run.run_kind !== 'regular' || !standingRuns(runs).some((r) => r.id === run.id)) return [];
  const out: Record<string, unknown>[] = [];
  const named = (people: readonly { employeeId: string; amountMinor: number }[]): Record<string, unknown> => (salary ? { openMinor: sum(people.map((p) => p.amountMinor)), employees: people } : {});
  const chain = standingChain(runs, run.id);
  // A payment of a run this one took the place of stands again: its reversal was reversed.
  const replaced = runs.filter((r) => r.run_month === run.run_month && !chain.some((c) => c.id === r.id)).flatMap((r) => paymentsOf(ctx, r.id)).filter((p) => p.stands);
  if (replaced.length > 0) out.push({ code: 'replaced_run_paid', netPayRunIds: replaced.map((p) => p.netPayRunId), hint: 'a payment of a replaced run of this month stands; reverse its entry with reverse_entry' });
  const m = monthBalance(ctx, realm, chain);
  // A payment taken back, then the booking, then the payment stands again.
  const unbooked = chain.filter((r) => !m.booked.some((b) => b.id === r.id) && settledWith(ctx, chain, r));
  if (unbooked.length > 0) out.push({ code: 'paid_run_not_posted', runIds: unbooked.map((r) => r.id), hint: 'a payment of this month stands and its run is not booked: payroll_run_post books it, or reverse_entry takes the payment back' });
  const due = m.uncovered.length > 0 || m.booked.length === 0 ? [] : payable(ctx, m).map((p) => ({ employeeId: p.employeeId, amountMinor: p.netMinor }));
  if (due.length > 0) {
    const standing = paymentsOfMonth(ctx, chain).filter((p) => p.stands);
    const revived = standing.filter((p) => ctx.store.db.prepare('SELECT 1 FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ?').get(ctx.workspaceId, p.entryId) !== undefined);
    if (revived.length > 0) out.push({ code: 'run_revived', netPayRunIds: standing.map((p) => p.netPayRunId), hint: 'the reversal of a payment was reversed, so more than one stands; reverse the entry of one of them with reverse_entry' });
    out.push({ code: 'month_open', ...named(due), hint: 'every run of the month is paid and yet somebody is owed (above zero) or owes; payroll_run_pay on this run settles it' });
  }
  const left = leftOutOf(ctx, m);
  if (left.length > 0) {
    out.push({
      code: 'payroll_residue_open',
      ...named(left),
      setting: 'payroll.negative_net',
      hint: `while the run is unpaid: payroll.negative_net = carry_forward and payroll_run_pay records it as a claim; afterwards: an entry of yours that credits payroll.net_pay_account, with the ref «${run.id}/<employee id>»`,
    });
  }
  if (m.unmatchedMinor > 0) out.push({ code: 'clearing_unmatched', ...(salary ? { amountMinor: m.unmatchedMinor } : {}), hint: `entries of yours clear more than was open, or name nobody of this month: the ref is «${run.id}/<employee id>»` });
  return out;
}
