/**
 * Lohn L4, US-Q04.36: THE ROWS OF A RUN and the state they give (§H-TENANT, append-only in both realms).
 *
 * A draft is the list of its steps (`run_drafts`, one row per version, R-L74): created, calculated, reviewed, released or
 * discarded. Its newest row says where it stands; the lines belong to the `calculated` row. The released run
 * (`payroll_runs`, live realm only) is one row and its lines, written once. Whether a released run is posted or paid is
 * read from the ledger, never stored (US-Q04.36 "state derived from the ledger").
 */

import type { WorkspaceContext } from '../../context.js';
import { isLiveNow } from '../../ledger/reversalChain.js';
import { linkedRows } from '../runLinks.js';
import type { RunLinkKind } from '../runLinks.js';
import { settledWages } from '../settledWages.js';
import { wageJournalReversalOf } from '../reverse.js';
import type { PayrollRealm } from './realm.js';
import type { RunKind, RunLine, RunRecord, RunSums, StoredLine, UsedPerson, WorkYearCase } from './runCompute.js';
import { INHOUSE_TABLES, LIVE_ONLY_TABLES } from './schema.js';
import { insertRow } from './versions.js';

const DRAFTS = INHOUSE_TABLES.find((t) => t.name === 'run_drafts')!;
const DRAFT_LINES = INHOUSE_TABLES.find((t) => t.name === 'run_draft_lines')!;
const RUNS = LIVE_ONLY_TABLES.find((t) => t.name === 'runs')!;
const RUN_LINES = LIVE_ONLY_TABLES.find((t) => t.name === 'run_lines')!;
const RUN_LINKS = LIVE_ONLY_TABLES.find((t) => t.name === 'run_links')!;

export type DraftStep = 'created' | 'calculated' | 'reviewed' | 'released' | 'discarded';

/** One line a person entered for this run only, on top of what the person's pay says. */
export interface RunEntry {
  readonly employeeId: string;
  readonly employment: number;
  readonly wagetypeNumber: string;
  readonly amountMinor: number;
  readonly label: string | null;
  /** The months the line was earned in (YYYY-MM), where that is not the month of the run. */
  readonly workFrom?: string;
  readonly workTo?: string;
  /** Charged by the rules of the work year (the Sonderregelung, US-Q04.53). */
  readonly workYear?: WorkYearCase;
}

/** What a person typed into a draft. */
export interface RunInputs {
  readonly entries: readonly RunEntry[];
  readonly leaveOut: readonly string[];
  /** Buy-ins into a pension fund taken from the wage of the month (US-Q04.52); absent where there are none. Of whoever is left out they stay here and count nothing. */
  readonly buyIns?: readonly BuyIn[];
}

/** What a person pays into their pension fund on top, through the wage of a month. */
export interface BuyIn {
  readonly employeeId: string;
  readonly contractId: string;
  readonly amountMinor: number;
}

export interface DraftRow {
  readonly id: string;
  readonly draft_id: string;
  readonly version: number;
  readonly step: DraftStep;
  readonly run_month: string;
  readonly run_kind: RunKind;
  readonly corrects_run_id: string | null;
  readonly reopens_run_id: string | null;
  readonly inputs_json: string;
  readonly record_json: string | null;
  readonly calculated_id: string | null;
  readonly gross_minor: number | null;
  readonly deductions_minor: number | null;
  readonly net_minor: number | null;
  readonly employer_minor: number | null;
  readonly run_id: string | null;
  readonly reason: string | null;
  readonly created_by: string;
  readonly created_at: string;
}

export interface RunRow {
  readonly id: string;
  readonly run_month: string;
  readonly run_kind: RunKind;
  readonly draft_id: string;
  readonly calculated_id: string;
  readonly corrects_run_id: string | null;
  readonly replaces_run_id: string | null;
  readonly record_json: string;
  readonly gross_minor: number;
  readonly deductions_minor: number;
  readonly net_minor: number;
  readonly employer_minor: number;
  readonly reviewed_by: string;
  readonly created_by: string;
  readonly created_at: string;
}

interface LineRow {
  id: string;
  employee_id: string;
  employment: number | null;
  origin: RunLine['origin'];
  source_id: string | null;
  reverses_line_id: string | null;
  wagetype_id: string | null;
  wagetype_number: string | null;
  label: string | null;
  line_kind: RunLine['lineKind'];
  from_day: string | null;
  to_day: string | null;
  rate_minor: number | null;
  share_num: number | null;
  share_den: number | null;
  amount_minor: number;
  account_number: string | null;
  cost_center_id: string | null;
  project_id: string | null;
  phase_id: string | null;
  reference_missing: number;
  catchup_as_negative_net: number;
}

/** Every step of one draft, oldest first; empty for a draft of another workspace. */
export function stepsOf(realm: PayrollRealm, workspaceId: string, draftId: string): DraftRow[] {
  return realm.db.prepare(`SELECT * FROM ${realm.tables.run_drafts} WHERE workspace_id = ? AND draft_id = ? ORDER BY version`).all(workspaceId, draftId) as DraftRow[];
}

/** The newest row of every draft, in the order the drafts were begun. */
export function draftHeads(realm: PayrollRealm, workspaceId: string): DraftRow[] {
  const heads = new Map<string, DraftRow>();
  for (const r of realm.db.prepare(`SELECT * FROM ${realm.tables.run_drafts} WHERE workspace_id = ? ORDER BY rowid`).all(workspaceId) as DraftRow[]) heads.set(r.draft_id, r);
  return [...heads.values()];
}

export const isOpen = (head: DraftRow): boolean => head.step !== 'released' && head.step !== 'discarded';

/** The calculation a draft stands on: its newest `calculated` row, or undefined when it was never calculated. */
export const calculationOf = (steps: readonly DraftRow[]): DraftRow | undefined => [...steps].reverse().find((s) => s.step === 'calculated');

/**
 * Everyone whose work the current version of a draft is (`payroll.run_release_by_other`): who entered the inputs it was
 * calculated from, and who calculated it since.
 */
export function handsOf(steps: readonly DraftRow[]): string[] {
  const work = steps.filter((s) => s.step === 'created' || s.step === 'calculated');
  const current = work[work.length - 1]?.inputs_json;
  let first = work.length - 1;
  while (first > 0 && work[first - 1]?.inputs_json === current) first -= 1;
  return [...new Set(work.slice(first).map((s) => s.created_by))];
}

const lineOf = (r: LineRow): StoredLine => ({
  id: r.id,
  employeeId: r.employee_id,
  employment: r.employment,
  origin: r.origin,
  sourceId: r.source_id,
  reversesLineId: r.reverses_line_id,
  wagetypeId: r.wagetype_id,
  wagetypeNumber: r.wagetype_number,
  label: r.label,
  lineKind: r.line_kind,
  from: r.from_day,
  to: r.to_day,
  rateMinor: r.rate_minor,
  shareNum: r.share_num,
  shareDen: r.share_den,
  amountMinor: r.amount_minor,
  accountNumber: r.account_number,
  costCenterId: r.cost_center_id,
  projectId: r.project_id,
  phaseId: r.phase_id,
  referenceMissing: r.reference_missing === 1,
  catchupAsNegativeNet: r.catchup_as_negative_net === 1,
});

const lineColumns = (l: RunLine, position: number): Record<string, unknown> => ({
  position,
  employee_id: l.employeeId,
  employment: l.employment,
  origin: l.origin,
  source_id: l.sourceId,
  reverses_line_id: l.reversesLineId,
  wagetype_id: l.wagetypeId,
  wagetype_number: l.wagetypeNumber,
  label: l.label,
  line_kind: l.lineKind,
  from_day: l.from,
  to_day: l.to,
  rate_minor: l.rateMinor,
  share_num: l.shareNum,
  share_den: l.shareDen,
  amount_minor: l.amountMinor,
  account_number: l.accountNumber,
  cost_center_id: l.costCenterId,
  project_id: l.projectId,
  phase_id: l.phaseId,
  reference_missing: l.referenceMissing ? 1 : 0,
  catchup_as_negative_net: l.catchupAsNegativeNet ? 1 : 0,
});

/** The lines of a calculation. */
export function draftLines(realm: PayrollRealm, workspaceId: string, calculatedId: string): StoredLine[] {
  return (realm.db.prepare(`SELECT * FROM ${realm.tables.run_draft_lines} WHERE workspace_id = ? AND calculated_id = ? ORDER BY position`).all(workspaceId, calculatedId) as LineRow[]).map(lineOf);
}

/** The lines of a released run. */
export function runLines(realm: PayrollRealm, workspaceId: string, runId: string): StoredLine[] {
  return (realm.db.prepare(`SELECT * FROM ${realm.tables.run_lines} WHERE workspace_id = ? AND run_id = ? ORDER BY position`).all(workspaceId, runId) as LineRow[]).map(lineOf);
}

/** Every released run, oldest first. The shadow realm has none, by construction. */
export function releasedRuns(realm: PayrollRealm, workspaceId: string): RunRow[] {
  if (realm.kind !== 'live') return [];
  return realm.db.prepare(`SELECT * FROM ${realm.tables.runs} WHERE workspace_id = ? ORDER BY rowid`).all(workspaceId) as RunRow[];
}

/**
 * The released runs no later run took the place of. A run that takes a month back is computed from the pay as it stands
 * then, so it takes the place of the run it reopens AND of every correction of that run: a correction never outlives the
 * run it corrects (R-L88).
 */
export function standingRuns(runs: readonly RunRow[]): RunRow[] {
  const replaced = new Set(runs.map((r) => r.replaces_run_id).filter((id) => id !== null));
  return runs.filter((r) => !replaced.has(r.id) && !(r.corrects_run_id !== null && replaced.has(r.corrects_run_id)));
}

/** A regular run and its corrections, as far as they stand, oldest first. */
export const standingChain = (runs: readonly RunRow[], runId: string): RunRow[] => standingRuns(runs).filter((r) => r.id === runId || r.corrects_run_id === runId);

/**
 * The lines that hold for a released run today: its own and those of its corrections, less every line a correction took
 * back. What a further correction reverses (US-Q04.39), and the wage the month really had.
 */
export function standingLines(realm: PayrollRealm, workspaceId: string, runs: readonly RunRow[], runId: string): StoredLine[] {
  const all = standingChain(runs, runId).flatMap((r) => runLines(realm, workspaceId, r.id));
  const reversed = new Set(all.map((l) => l.reversesLineId).filter((id) => id !== null));
  return all.filter((l) => l.reversesLineId === null && !reversed.has(l.id));
}

/** A person as a month holds them, with the record they were computed in. */
export interface StandingPerson {
  readonly person: UsedPerson;
  readonly record: RunRecord;
}

/** Everybody as the newest version holds them; whom a correction did not touch, as the version before it does. */
function standingPeople(newestFirst: readonly RunRecord[]): Map<string, StandingPerson> {
  const out = new Map<string, StandingPerson>();
  let asked = (_id: string): boolean => true;
  for (const record of newestFirst) {
    for (const person of record.people) if (asked(person.employeeId)) out.set(person.employeeId, { person, record });
    const older = new Set((record.untouched ?? []).map((p) => p.employeeId).filter(asked));
    asked = (id) => older.has(id);
  }
  return out;
}

/**
 * A month as it stands today: its released run with the corrections, else the newest draft of its regular run that was
 * calculated (a trial payroll has only drafts). Undefined when neither exists. The record is that of the newest version;
 * `people` holds everybody with the record they stand in.
 */
export function monthAsItStands(realm: PayrollRealm, workspaceId: string, month: string): { readonly released: boolean; readonly record: RunRecord; readonly people: ReadonlyMap<string, StandingPerson>; readonly lines: readonly RunLine[] } | undefined {
  const runs = releasedRuns(realm, workspaceId);
  const run = standingRuns(runs).find((r) => r.run_kind === 'regular' && r.run_month === month);
  if (run !== undefined) {
    const records = standingChain(runs, run.id).reverse().map((r) => JSON.parse(r.record_json) as RunRecord);
    return { released: true, record: records[0]!, people: standingPeople(records), lines: standingLines(realm, workspaceId, runs, run.id) };
  }
  const heads = draftHeads(realm, workspaceId).filter((d) => d.run_kind === 'regular' && d.run_month === month && d.step !== 'discarded');
  const calculation = heads.map((d) => calculationOf(stepsOf(realm, workspaceId, d.draft_id))).filter((c) => c !== undefined).pop();
  if (calculation === undefined) return undefined;
  const record = JSON.parse(calculation.record_json!) as RunRecord;
  return { released: false, record, people: standingPeople([record]), lines: draftLines(realm, workspaceId, calculation.id) };
}

export interface RunPosting {
  readonly wageJournalPostId: string;
  readonly postedEntryId: string;
  readonly entryDate: string;
  /** The entry that took it back, or null while it stands. */
  readonly reversalEntryId: string | null;
}

/** Every wage journal a run was booked as (US-Q01.13), oldest first: at most the last one stands. */
export function postingsOf(ctx: WorkspaceContext, runId: string): RunPosting[] {
  return linkedRows(ctx, runId, 'journal').map((id) => {
    const row = ctx.store.db.prepare('SELECT posted_entry_id AS entry, entry_date AS day FROM wage_journal_posts WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as { entry: string; day: string };
    return { wageJournalPostId: id, postedEntryId: row.entry, entryDate: row.day, reversalEntryId: wageJournalReversalOf(ctx, row.entry) };
  });
}

/** Whether a booking of the run stands in the ledger. */
export const isPosted = (ctx: WorkspaceContext, runId: string): boolean => postingsOf(ctx, runId).some((p) => p.reversalEntryId === null);

export interface RunPayment {
  readonly netPayRunId: string;
  readonly entryId: string;
  readonly executionDate: string;
  /** Whether its entry stands now: `reverse_entry` takes a payment back, and that reversal reversed revives it. */
  readonly stands: boolean;
}

/** Every payment of a run (US-Q02.7), oldest first. */
export const paymentsOf = (ctx: WorkspaceContext, runId: string): RunPayment[] => paymentsOfMonth(ctx, [{ id: runId }]);

/** The payments of a month: of a run and its corrections (`chain`), oldest first. */
export function paymentsOfMonth(ctx: WorkspaceContext, chain: readonly { readonly id: string }[]): RunPayment[] {
  return linkedRows(ctx, chain.map((r) => r.id), 'pay').map((id) => {
    const row = ctx.store.db.prepare('SELECT entry_id AS entry, execution_date AS day FROM payroll_net_pay_runs WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as { entry: string; day: string };
    return { netPayRunId: id, entryId: row.entry, executionDate: row.day, stands: isLiveNow(ctx, row.entry) };
  });
}

/** What was said about a payment of the month that belongs to none of its runs: it was this wage, or something else beside it. */
export interface ElsewhereAnswer {
  readonly paymentId: string;
  readonly employeeId: string;
  readonly amountMinor: number;
  readonly said: 'deduct' | 'beside';
}

/** Kept with a payment (and with one prepared): the booked runs it settled, those of them no payment covered before it, and the answers given with it. */
export interface PaymentNote {
  readonly settles: readonly string[];
  readonly covers: readonly string[];
  readonly answers: readonly ElsewhereAnswer[];
}

export function paymentNoteOf(ctx: WorkspaceContext, kind: 'pay' | 'pay_request' | 'answer', targetId: string): PaymentNote {
  const row = ctx.store.db.prepare('SELECT payment_json AS note FROM payroll_run_links WHERE workspace_id = ? AND kind = ? AND target_id = ?').get(ctx.workspaceId, kind, targetId) as { note: string };
  return JSON.parse(row.note) as PaymentNote;
}

/** The newest standing payment of the month that covers this run of it, or undefined. */
export function coveringPayment(ctx: WorkspaceContext, chain: readonly RunRow[], run: RunRow): RunPayment | undefined {
  return paymentsOfMonth(ctx, chain).filter((p) => p.stands && paymentNoteOf(ctx, 'pay', p.netPayRunId).covers.includes(run.id)).at(-1);
}

/** Whether a standing payment of the month was worked out with this run in the ledger: its booking then stays. */
export const settledWith = (ctx: WorkspaceContext, chain: readonly RunRow[], run: RunRow): boolean =>
  paymentsOfMonth(ctx, chain).some((p) => p.stands && paymentNoteOf(ctx, 'pay', p.netPayRunId).settles.includes(run.id));

/** Whether something other than a correction's payment settled the month for somebody in it: a net-pay list. */
export function listSettled(ctx: WorkspaceContext, chain: readonly RunRow[]): boolean {
  // Someone only a correction brought into the month counts as well.
  const people = new Set(chain.flatMap((r) => (JSON.parse(r.record_json) as RunRecord).people.map((p) => p.employeeId)));
  return settledWages(ctx, { runMonth: chain[0]!.run_month }).some((w) => !w.correction && people.has(w.employeeId));
}

export type RunState = 'released' | 'posted' | 'paid' | 'replaced';

/** The next step of a draft. Every step carries the inputs in force, so a change shows its old and its new value. */
export function writeStep(ctx: WorkspaceContext, realm: PayrollRealm, before: DraftRow | undefined, step: Partial<DraftRow> & { readonly step: DraftStep }): DraftRow {
  const row: DraftRow = {
    draft_id: before?.draft_id ?? ctx.ids.next('psh_draft'),
    run_month: before?.run_month ?? '',
    run_kind: before?.run_kind ?? 'regular',
    corrects_run_id: before?.corrects_run_id ?? null,
    reopens_run_id: before?.reopens_run_id ?? null,
    inputs_json: before?.inputs_json ?? '',
    record_json: null,
    calculated_id: null,
    gross_minor: null,
    deductions_minor: null,
    net_minor: null,
    employer_minor: null,
    run_id: null,
    reason: null,
    ...step,
    id: ctx.ids.next('psh_step'),
    version: (before?.version ?? 0) + 1,
    created_by: ctx.actor,
    created_at: ctx.clock.now(),
  };
  insertRow(ctx, realm, DRAFTS, row as unknown as Record<string, unknown>);
  return row;
}

export const sumColumns = (s: RunSums): { gross_minor: number; deductions_minor: number; net_minor: number; employer_minor: number } => ({
  gross_minor: s.grossMinor,
  deductions_minor: s.deductionsMinor,
  net_minor: s.netMinor,
  employer_minor: s.employerMinor,
});

export function writeDraftLines(ctx: WorkspaceContext, realm: PayrollRealm, calculatedId: string, lines: readonly RunLine[]): void {
  lines.forEach((l, i) => insertRow(ctx, realm, DRAFT_LINES, { id: ctx.ids.next('psh_line'), calculated_id: calculatedId, ...lineColumns(l, i + 1) }));
}

/** Write the released run once: its row and the lines of the calculation that was reviewed. Live realm only. */
export function writeRun(ctx: WorkspaceContext, realm: PayrollRealm, calculation: DraftRow, reviewedBy: string, lines: readonly RunLine[]): string {
  if (realm.kind !== 'live') throw new Error('a run is released in the live realm only');
  const id = ctx.ids.next('payroll_run');
  insertRow(ctx, realm, RUNS, {
    id,
    run_month: calculation.run_month,
    run_kind: calculation.run_kind,
    draft_id: calculation.draft_id,
    calculated_id: calculation.id,
    corrects_run_id: calculation.corrects_run_id,
    replaces_run_id: calculation.reopens_run_id,
    record_json: calculation.record_json,
    gross_minor: calculation.gross_minor,
    deductions_minor: calculation.deductions_minor,
    net_minor: calculation.net_minor,
    employer_minor: calculation.employer_minor,
    reviewed_by: reviewedBy,
  });
  lines.forEach((l, i) => insertRow(ctx, realm, RUN_LINES, { id: ctx.ids.next('payroll_run_line'), run_id: id, ...lineColumns(l, i + 1) }));
  return id;
}

/** Name the row of the book a run was booked as; in the transaction that wrote the row. */
export function linkRow(ctx: WorkspaceContext, realm: PayrollRealm, runId: string, kind: RunLinkKind, targetId: string, note?: PaymentNote): void {
  if (realm.kind !== 'live') throw new Error('a run is booked in the live realm only');
  insertRow(ctx, realm, RUN_LINKS, { id: ctx.ids.next('payroll_run_link'), run_id: runId, kind, target_id: targetId, payment_json: note === undefined ? null : JSON.stringify(note) });
}
