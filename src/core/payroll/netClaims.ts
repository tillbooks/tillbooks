/**
 * Lohn US-Q02.9 (li-net-zero, D282 points 3, 10, 12 to 14, slice L1c, r8): a negative net is never wired; under
 * `payroll.negative_net = carry_forward` it becomes a CLAIM on the person, held and settled here.
 *
 * THE APPROACH (r7 model, kept in r8, R-L19): the claim is posted INSIDE a run's own «Nettolöhne» entry, as two lines
 * of it (Debit `payroll.advance_account` 1140, Credit `payroll.net_pay_account` 2260, `payout.ts`): a net-pay run's,
 * or, when the list wires nothing and `payroll.claim_only_list = post`, a claim-only run's (R-L21). It therefore
 * stands and falls with exactly the entry that carries it.
 *  - HEAD (`payroll_net_claims`): one per person and month, with its RF reference; no amount, no state; its kind is
 *    read from the exit date (`exit_claim` when the person leaves in or before the month).
 *  - LINES (`payroll_net_claim_lines`): per run and person, the negative net the run carried, naming EITHER the
 *    net-pay run OR the claim-only run.
 *  - MOVES (`payroll_net_claim_moves`): `paid_in`, `offset_by_run`, `provider_carried`, `refunded` are the
 *    person's money; `written_off` is the business's loss.
 *    `set_off` (L4) moves the person's money from one claim to another of theirs (`claimSetOff.ts`).
 * THE STATE is `claimState.ts`'s: one reading for every reader.
 *
 * §H-TENANT: every statement is scoped by `ctx.workspaceId`. Append-only by trigger (`payoutSchema.ts`).
 */

import { createHash } from 'node:crypto';
import type { WorkspaceContext } from '../context.js';
import { employmentsOf, employmentsOrRecord } from '../hr/employments.js';
import { readEmployeeRow } from '../hr/reads.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { postEventInternalChecked } from '../ledger/postingRules/door.js';
import { isGovernedSeat } from '../access/capability.js';
import { buildScorReference } from '../sales/qrbill.js';
import { bookToday, isCalendarDay } from '../time/day.js';
import { SUMMARY_MARKER } from './glDetail.js';
import { claimEvents, claimFigures, claimState, claimStateWithWriteoffs, linesOf, live, moveStands, movesOf, owedParts, readClaim, setOffsGivenBy, sumEvents } from './claimState.js';
import type { ClaimMoveKind, ClaimRow, ClaimState, NetClaimKind } from './claimState.js';
import type { ClaimShare } from './offsets.js';
import { accountNumberOf, claimApart, claimBalances } from './claimAccounts.js';
import type { AccountShare } from './claimAccounts.js';
import { setOffBasisFell, setOffPairs, settleBySetOff } from './claimSetOff.js';

export { claimFigures, claimState, claimStateWithWriteoffs } from './claimState.js';
export type { ClaimMoveKind, ClaimState, NetClaimKind } from './claimState.js';

/** The source tag of a claim's own entries (the net-pay writer's tag, `payout.ts`). */
const CLAIM_SOURCE = 'manual';

const SETTLE_KINDS_BY_VERB: readonly ClaimMoveKind[] = ['paid_in', 'written_off', 'provider_carried', 'refunded', 'set_off', 'set_off_undo'];

function accountIdByNumber(ctx: WorkspaceContext, number: string): string | undefined {
  const row = ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number) as { id: string } | undefined;
  return row?.id;
}

/** The structured creditor reference of a claim (ISO 11649 «RF», the A11 derivation), minted from its id. */
export function claimReference(claimId: string, attempt = 0): string {
  const seed = createHash('sha256').update(attempt === 0 ? claimId : `${claimId}:${attempt}`).digest('hex').slice(0, 19).toUpperCase();
  return buildScorReference(`LF${seed}`);
}

/** A reference no claim and no issued document of the workspace carries yet (r6 critic LOW o). */
function freshClaimReference(ctx: WorkspaceContext, claimId: string): string {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const rf = claimReference(claimId, attempt);
    const taken =
      ctx.store.db.prepare('SELECT 1 FROM payroll_net_claims WHERE workspace_id = ? AND rf_reference = ?').get(ctx.workspaceId, rf) !== undefined ||
      ctx.store.db.prepare('SELECT 1 FROM document_snapshot WHERE workspace_id = ? AND (scor_reference = ? OR qr_reference = ?)').get(ctx.workspaceId, rf, rf) !== undefined;
    if (!taken) return rf;
  }
  throw new Error('no free creditor reference for the claim');
}

function normaliseReference(value: string | null): string {
  return (value ?? '').replace(/\s+/g, '').toUpperCase();
}

/** The claim kind of a negative net: `exit_claim` when the person leaves in or before the run month (no next run). */
export function claimKindFor(endsOn: string | null, runMonth: string): NetClaimKind {
  return endsOn !== null && endsOn.slice(0, 7) <= runMonth ? 'exit_claim' : 'carry_forward';
}

/** The last day of the employment the person was paid for in the month: the newest one that had begun by its end. */
function lastDayFor(ctx: WorkspaceContext, employeeId: string, month: string): string | null {
  const row = readEmployeeRow(ctx, employeeId);
  if (row === undefined) return null;
  return employmentsOrRecord(employmentsOf(ctx, row), row).filter((j) => j.startsOn.slice(0, 7) <= month).pop()?.endsOn ?? null;
}

/** The kind of a claim, read now from the person's employments (r6 critic M6: never stored, never in the key). */
export function claimKindOf(ctx: WorkspaceContext, claim: { employee_id: string; claim_month: string }): NetClaimKind {
  return claimKindFor(lastDayFor(ctx, claim.employee_id, claim.claim_month), claim.claim_month);
}

/** A standing run of a month: a net-pay run or a claim-only run (R-L21). */
export interface StandingRunRef {
  id: string;
  kind: 'net_pay' | 'claim_only';
}

/** A negative net a run carries under `carry_forward`. */
export interface CarriedLine {
  employeeId: string;
  employeeName: string;
  netMinor: number;
  /** Default `negative_net`. */
  lineKind?: 'negative_net' | 'catchup';
}

/**
 * Inside the run's transaction, after its entry (which already carries the claim lines): one head per carried person
 * and month (made when missing) and one line per person, tied to the run (a net-pay run's `runId` OR a claim-only
 * run's `claimRunId`, never both: the table's CHECK holds it a second time) and its entry.
 */
export function writeRunClaims(
  ctx: WorkspaceContext,
  input: { runId?: string; claimRunId?: string; runEntryId: string; runMonth: string; accountId: string; carried: readonly CarriedLine[] },
): { claimId: string; employeeId: string; netMinor: number; rfReference: string }[] {
  const at = ctx.clock.now();
  const out: { claimId: string; employeeId: string; netMinor: number; rfReference: string }[] = [];
  for (const c of input.carried) {
    let head = ctx.store.db
      .prepare('SELECT id, rf_reference FROM payroll_net_claims WHERE workspace_id = ? AND employee_id = ? AND claim_month = ?')
      .get(ctx.workspaceId, c.employeeId, input.runMonth) as { id: string; rf_reference: string } | undefined;
    if (head === undefined) {
      const claimId = ctx.ids.next('pcl');
      const rf = freshClaimReference(ctx, claimId);
      ctx.store.db
        .prepare('INSERT INTO payroll_net_claims (id, workspace_id, employee_id, claim_month, rf_reference, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(claimId, ctx.workspaceId, c.employeeId, input.runMonth, rf, at);
      ctx.audit.record({ entityKind: 'payroll_net_claim', entityId: claimId, action: 'create', actor: ctx.actor, at });
      head = { id: claimId, rf_reference: rf };
    }
    ctx.store.db
      .prepare(
        `INSERT INTO payroll_net_claim_lines (id, workspace_id, claim_id, employee_id, line_kind, run_id, claim_run_id, run_entry_id, net_minor, created_at, account_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ctx.ids.next('pcn'), ctx.workspaceId, head.id, c.employeeId, c.lineKind ?? 'negative_net', input.runId ?? null, input.claimRunId ?? null, input.runEntryId, c.netMinor, at, input.accountId);
    out.push({ claimId: head.id, employeeId: c.employeeId, netMinor: c.netMinor, rfReference: head.rf_reference });
  }
  return out;
}

/**
 * Inside the run's transaction (L4, US-Q02.13): what the run deducted for a claim (`offset_by_run`) and what it paid
 * back of an overpaid one (`refunded`), one row per account the claim stands on (R-L89), each naming the run and its
 * entry, so reversing that entry undoes it.
 */
export function writeRunClaimMoves(
  ctx: WorkspaceContext,
  input: { runId: string; runEntryId: string; offsets: readonly ClaimShare[]; refunds: readonly ClaimShare[] },
): void {
  const at = ctx.clock.now();
  const insert = ctx.store.db.prepare(
    `INSERT INTO payroll_net_claim_moves (id, workspace_id, claim_id, kind, amount_minor, entry_id, run_id, payer_confirmed, reason, actor, created_at, account_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
  );
  for (const [kind, shares] of [['offset_by_run', input.offsets], ['refunded', input.refunds]] as const) {
    for (const c of shares) {
      for (const p of c.parts) {
        const moveId = ctx.ids.next('pcm');
        insert.run(moveId, ctx.workspaceId, c.claimId, kind, p.amountMinor, input.runEntryId, input.runId, c.unlimitedReason ?? null, ctx.actor, at, p.accountId);
        ctx.audit.record({ entityKind: 'payroll_net_claim_move', entityId: moveId, action: 'create', actor: ctx.actor, at });
        if (c.unlimitedReason !== undefined) ctx.audit.record({ entityKind: 'payroll_offset_unlimited', entityId: moveId, action: 'create', actor: ctx.actor, at });
      }
    }
  }
}

/**
 * The open claims of the given people (open amount above zero), as the net-pay preview shows them («offene Forderung»).
 * Read only; an empty list for a book that never carried a claim.
 */
export function openClaimsOf(ctx: WorkspaceContext, employeeIds: readonly string[]): { claimId: string; employeeId: string; claimMonth: string; openMinor: number }[] {
  const out: { claimId: string; employeeId: string; claimMonth: string; openMinor: number }[] = [];
  const stmt = ctx.store.db.prepare('SELECT id, employee_id, claim_month FROM payroll_net_claims WHERE workspace_id = ? AND employee_id = ? ORDER BY claim_month, id');
  for (const employeeId of new Set(employeeIds)) {
    for (const c of stmt.all(ctx.workspaceId, employeeId) as { id: string; employee_id: string; claim_month: string }[]) {
      const open = claimState(ctx, c.id).openMinor;
      if (open > 0) out.push({ claimId: c.id, employeeId: c.employee_id, claimMonth: c.claim_month, openMinor: open });
    }
  }
  return out;
}

/**
 * r6 critic LOW j: `carry_forward` assumes the provider leaves the negative net in 2260. A posted wage journal of the
 * month that already debits the advance account may carry the shortfall itself: the preview warns.
 */
export function providerBookedClaim(ctx: WorkspaceContext, runMonth: string, advanceAccountId: string): string[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT w.id AS id, w.posted_entry_id AS entry FROM wage_journal_posts w
         JOIN journal_line l ON l.entry_id = w.posted_entry_id
        WHERE w.workspace_id = ? AND substr(w.entry_date, 1, 7) = ? AND l.account_id = ? AND l.debit_minor > 0`,
    )
    .all(ctx.workspaceId, runMonth, advanceAccountId) as { id: string; entry: string }[];
  return rows.filter((r) => live(ctx, r.entry)).map((r) => r.id);
}

// --- payroll_claim_settle ---------------------------------------------------------------------------------------

export interface PayrollClaimSettleInput {
  claimId: string;
  kind: string;
  amountMinor: number;
  entryId?: string;
  payerConfirmed?: boolean;
  reason?: string;
  wageJournalPostId?: string;
  journalLineId?: string;
  date?: string;
  /** Only `set_off`: the claim whose overpaid money pays this one, and the day the person was told (L4, US-Q02.13). */
  fromClaimId?: string;
  declaredOn?: string;
  /** Only `set_off_undo`: the set-off to take back. */
  undoMoveId?: string;
  /** The open amount the caller decided on (the preview's `openMinor`): another one now is `claim_open_changed`. */
  expectOpenMinor?: number;
  confirm?: boolean;
  idempotencyKey: string;
}

class SettleAbort extends Error {
  constructor(readonly result: Result) {
    super('payroll_claim_settle aborted');
  }
}

/** An entry a payroll writer posted belongs to its own record and is never a repayment (US-Q02.9). */
function payrollWriterEntry(ctx: WorkspaceContext, entryId: string): boolean {
  const probes = [
    'SELECT 1 FROM payroll_net_pay_runs WHERE workspace_id = ? AND entry_id = ?',
    'SELECT 1 FROM payroll_net_claim_runs WHERE workspace_id = ? AND entry_id = ?',
    'SELECT 1 FROM payroll_advances WHERE workspace_id = ? AND entry_id = ?',
    'SELECT 1 FROM wage_journal_posts WHERE workspace_id = ? AND posted_entry_id = ?',
    'SELECT 1 FROM payroll_settlements WHERE workspace_id = ? AND posted_entry_id = ?',
    'SELECT 1 FROM payroll_accruals WHERE workspace_id = ? AND entry_id = ?',
    "SELECT 1 FROM payroll_net_claim_moves WHERE workspace_id = ? AND entry_id = ? AND kind IN ('written_off','offset_by_run')",
    'SELECT 1 FROM payroll_net_claim_lines WHERE workspace_id = ? AND run_entry_id = ?',
  ];
  return probes.some((sql) => ctx.store.db.prepare(sql).get(ctx.workspaceId, entryId) !== undefined);
}

/** The credit an entry posts to an account (sum over its lines). */
function creditOn(ctx: WorkspaceContext, entryId: string, accountId: string): number {
  const row = ctx.store.db
    .prepare('SELECT COALESCE(SUM(credit_minor), 0) AS c FROM journal_line WHERE entry_id = ? AND account_id = ?')
    .get(entryId, accountId) as { c: number };
  return row.c;
}

/** The debit an entry posts to an account (sum over its lines). */
function debitOn(ctx: WorkspaceContext, entryId: string, accountId: string): number {
  const row = ctx.store.db
    .prepare('SELECT COALESCE(SUM(debit_minor), 0) AS d FROM journal_line WHERE entry_id = ? AND account_id = ?')
    .get(entryId, accountId) as { d: number };
  return row.d;
}

/**
 * What `refunded` moves (or standing `paid_in` moves) of ANY claim already took from what an entry books to an account.
 * A move from before L4 names no account and counts on every one: its entry had one advance account only.
 */
function entryUsed(ctx: WorkspaceContext, kind: 'refunded' | 'paid_in', entryId: string, accountId: string): number {
  const row = ctx.store.db
    .prepare('SELECT COALESCE(SUM(amount_minor), 0) AS n FROM payroll_net_claim_moves WHERE workspace_id = ? AND kind = ? AND entry_id = ? AND (account_id = ? OR account_id IS NULL)')
    .get(ctx.workspaceId, kind, entryId, accountId) as { n: number };
  return row.n;
}

/** What `provider_carried` moves already took from one wage journal line. */
function carriedUsed(ctx: WorkspaceContext, lineId: string): number {
  const row = ctx.store.db
    .prepare("SELECT COALESCE(SUM(amount_minor), 0) AS n FROM payroll_net_claim_moves WHERE workspace_id = ? AND kind = 'provider_carried' AND journal_line_id = ?")
    .get(ctx.workspaceId, lineId) as { n: number };
  return row.n;
}

/** The bank line booked into `entryId` (A39 link kind `journal_entry`) and its structured reference, if any. */
function bankLineOf(ctx: WorkspaceContext, entryId: string): { bankTxnId: string; reference: string } | undefined {
  const row = ctx.store.db
    .prepare(
      `SELECT t.id AS id, t.reference_value AS ref FROM bank_txn_link l JOIN bank_txn t ON t.workspace_id = l.workspace_id AND t.id = l.bank_txn_id
        WHERE l.workspace_id = ? AND l.kind = 'journal_entry' AND l.target_id = ?
        ORDER BY l.created_at DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, entryId) as { id: string; ref: string | null } | undefined;
  return row === undefined ? undefined : { bankTxnId: row.id, reference: normaliseReference(row.ref) };
}

interface SettlePlan {
  kind: ClaimMoveKind;
  amountMinor: number;
  entryId: string | null;
  wageJournalPostId: string | null;
  journalLineId: string | null;
  bankTxnId: string | null;
  payerConfirmed: boolean;
  reason: string | null;
  /** The account the claim stands on, which this settlement brings nearer to zero (R-L89). */
  accountId: string;
  posting: { date: string; debitAccountNumber: string; creditAccountNumber: string; debitAccountId: string; creditAccountId: string; description: string } | null;
  shown: Record<string, unknown>;
  warnings: Record<string, unknown>[];
}

function planSettlement(ctx: WorkspaceContext, claim: ClaimRow, input: PayrollClaimSettleInput): SettlePlan | Result {
  const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 500) : '';
  const kind = input.kind as ClaimMoveKind;
  const warnings: Record<string, unknown>[] = [];
  // The claim's own account, never today's `payroll.advance_account` (R-L89). A claim on two accounts is settled one
  // account at a time: the one that takes the whole amount, else the first the entry reaches.
  const balances = claimBalances(ctx, claim.id, kind === 'refunded' ? 'owed' : 'open');
  if (balances.length === 0) throw new Error(`claim ${claim.id} stands on no account`);
  const pick = (leftOn: (accountId: string) => number): AccountShare =>
    balances.find((b) => b.amountMinor >= input.amountMinor && leftOn(b.accountId) >= input.amountMinor) ?? balances.find((b) => leftOn(b.accountId) > 0) ?? (balances[0] as AccountShare);
  const tooMuchFor = (on: AccountShare): Result | null =>
    on.amountMinor >= input.amountMinor
      ? null
      : err(kind === 'refunded' ? 'refund_exceeds_owed' : 'settle_exceeds_open', {
          claimId: claim.id, account: accountNumberOf(ctx, on.accountId), amountMinor: input.amountMinor,
          ...(kind === 'refunded' ? { owedMinor: on.amountMinor } : { openMinor: on.amountMinor }),
          reason: 'this claim stands on more than one account; settle it one account at a time',
        });
  const base = { wageJournalPostId: null, journalLineId: null, bankTxnId: null, posting: null, shown: {}, warnings };

  if (kind === 'paid_in') {
    if (typeof input.entryId !== 'string' || input.entryId === '') {
      return err('invalid_input', { field: 'entryId', reason: 'paid_in names the entry the repayment was already booked with (bank inbox or a hand booking to the advance account); this verb never books a bank line itself' });
    }
    const entry = ctx.store.db
      .prepare('SELECT id, status, reverses_entry_id FROM journal_entry WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, input.entryId) as { id: string; status: string; reverses_entry_id: string | null } | undefined;
    if (entry === undefined) return err('entry_not_found', { entryId: input.entryId });
    const leftOn = (accountId: string): number => creditOn(ctx, entry.id, accountId) - entryUsed(ctx, 'paid_in', entry.id, accountId);
    const on = pick(leftOn);
    const advanceNumber = accountNumberOf(ctx, on.accountId);
    const notCredit = (why: string): Result => err('entry_not_claim_credit', { entryId: input.entryId, account: advanceNumber, reason: why });
    if (entry.status !== 'posted') return notCredit('the entry is not posted');
    if (entry.reverses_entry_id !== null) return notCredit('a reversal entry is never a repayment');
    if (!live(ctx, entry.id)) return notCredit('the entry is reversed');
    if (payrollWriterEntry(ctx, entry.id)) return notCredit('a payroll writer posted it; it belongs to its own record and is never counted twice');
    const credit = creditOn(ctx, entry.id, on.accountId);
    if (credit <= 0) return notCredit('the entry does not credit the advance account');
    const left = leftOn(on.accountId);
    if (left < input.amountMinor) {
      return err('entry_not_claim_credit', { entryId: entry.id, account: advanceNumber, creditMinor: credit, leftMinor: Math.max(0, left), reason: 'the entry\'s credit to the advance account is already used by other repayments' });
    }
    const tooMuch = tooMuchFor(on);
    if (tooMuch !== null) return tooMuch;
    const line = bankLineOf(ctx, entry.id);
    const tied = line !== undefined && line.reference === normaliseReference(claim.rf_reference);
    if (!tied) {
      if (input.payerConfirmed !== true || reason === '') {
        return err('claim_payer_unconfirmed', {
          claimId: claim.id,
          rfReference: claim.rf_reference,
          // As provider_carried does: what the entry still has, so the asker need not guess it.
          entryCreditMinor: credit,
          entryLeftMinor: left,
          reason: 'the entry carries no bank line with this claim\'s RF reference; a person confirms the payer with payerConfirmed:true and a reason',
        });
      }
      warnings.push({ code: 'claim_reference_missing', rfReference: claim.rf_reference });
    }
    return { ...base, accountId: on.accountId, kind, amountMinor: input.amountMinor, entryId: entry.id, bankTxnId: line?.bankTxnId ?? null, payerConfirmed: !tied, reason: reason === '' ? null : reason, shown: { entryCreditMinor: credit, entryLeftMinor: left } };
  }

  if (kind === 'refunded') {
    // r7, r6 critic M4: the business paid back what was settled beyond the claim; the payment is already booked.
    if (typeof input.entryId !== 'string' || input.entryId === '') {
      return err('invalid_input', { field: 'entryId', reason: 'refunded names the entry the payment to the person was already booked with (debiting the advance account); this verb never books a bank line itself' });
    }
    const entry = ctx.store.db
      .prepare('SELECT id, status, reverses_entry_id FROM journal_entry WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, input.entryId) as { id: string; status: string; reverses_entry_id: string | null } | undefined;
    if (entry === undefined) return err('entry_not_found', { entryId: input.entryId });
    const leftOn = (accountId: string): number => debitOn(ctx, entry.id, accountId) - entryUsed(ctx, 'refunded', entry.id, accountId);
    const on = pick(leftOn);
    const advanceNumber = accountNumberOf(ctx, on.accountId);
    const notDebit = (why: string): Result => err('entry_not_claim_credit', { entryId: input.entryId, account: advanceNumber, reason: why });
    if (entry.status !== 'posted') return notDebit('the entry is not posted');
    if (entry.reverses_entry_id !== null) return notDebit('a reversal entry is never a refund');
    if (!live(ctx, entry.id)) return notDebit('the entry is reversed');
    if (payrollWriterEntry(ctx, entry.id)) return notDebit('a payroll writer posted it; it belongs to its own record and is never counted twice');
    const debit = debitOn(ctx, entry.id, on.accountId);
    if (debit <= 0) return notDebit('the entry does not debit the advance account');
    const left = leftOn(on.accountId);
    if (left < input.amountMinor) return err('entry_not_claim_credit', { entryId: entry.id, account: advanceNumber, debitMinor: debit, leftMinor: Math.max(0, left), reason: 'the entry\'s debit to the advance account is already used by other refunds' });
    const tooMuch = tooMuchFor(on);
    if (tooMuch !== null) return tooMuch;
    if (input.payerConfirmed !== true || reason === '') {
      return err('claim_payer_unconfirmed', { claimId: claim.id, reason: 'a person confirms that this payment went to the person (payerConfirmed:true and a reason)' });
    }
    return { ...base, accountId: on.accountId, kind, amountMinor: input.amountMinor, entryId: entry.id, bankTxnId: bankLineOf(ctx, entry.id)?.bankTxnId ?? null, payerConfirmed: true, reason, shown: { entryDebitMinor: debit, entryLeftMinor: left } };
  }

  if (kind === 'written_off') {
    if (reason === '') return err('writeoff_reason_required', { field: 'reason' });
    const writeoffNumber = getSetting<string>(ctx, 'payroll.claim_writeoff_account');
    const writeoffId = accountIdByNumber(ctx, writeoffNumber);
    if (writeoffId === undefined) return err('account_not_found', { setting: 'payroll.claim_writeoff_account', number: writeoffNumber });
    const date = input.date ?? bookToday(ctx);
    const periodOpen = ctx.periods.assertOpen(date);
    if (!periodOpen.ok) return periodOpen;
    const on = pick(() => input.amountMinor);
    const tooMuch = tooMuchFor(on);
    if (tooMuch !== null) return tooMuch;
    return {
      ...base,
      accountId: on.accountId,
      kind,
      amountMinor: input.amountMinor,
      entryId: null,
      payerConfirmed: false,
      reason,
      posting: { date, debitAccountNumber: writeoffNumber, creditAccountNumber: accountNumberOf(ctx, on.accountId), debitAccountId: writeoffId, creditAccountId: on.accountId, description: SUMMARY_MARKER.claimWrittenOff(claim.claim_month) },
    };
  }

  // provider_carried (r5 critic N5): always a person's confirmation, with what else the line may be in the preview.
  if (typeof input.wageJournalPostId !== 'string' || input.wageJournalPostId === '') return err('invalid_input', { field: 'wageJournalPostId' });
  if (typeof input.journalLineId !== 'string' || input.journalLineId === '') return err('invalid_input', { field: 'journalLineId' });
  const wjp = ctx.store.db
    .prepare('SELECT id, posted_entry_id, entry_date FROM wage_journal_posts WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input.wageJournalPostId) as { id: string; posted_entry_id: string; entry_date: string } | undefined;
  if (wjp === undefined) return err('wage_journal_not_found', { wageJournalPostId: input.wageJournalPostId });
  const notCarried = (why: string): Result => err('entry_not_claim_credit', { wageJournalPostId: wjp.id, journalLineId: input.journalLineId, account: accountNumberOf(ctx, (balances[0] as AccountShare).accountId), reason: why });
  if (!live(ctx, wjp.posted_entry_id)) return notCarried('the wage journal is reversed');
  const line = ctx.store.db
    .prepare('SELECT id, entry_id, account_id, credit_minor FROM journal_line WHERE id = ?')
    .get(input.journalLineId) as { id: string; entry_id: string; account_id: string; credit_minor: number } | undefined;
  if (line === undefined || line.entry_id !== wjp.posted_entry_id) return notCarried('the line is not a line of that wage journal');
  const on = balances.find((b) => b.accountId === line.account_id);
  if (on === undefined || line.credit_minor <= 0) return notCarried('the line does not credit the advance account');
  const left = line.credit_minor - carriedUsed(ctx, line.id);
  if (left < input.amountMinor) {
    return err('entry_not_claim_credit', { wageJournalPostId: wjp.id, journalLineId: line.id, creditMinor: line.credit_minor, leftMinor: Math.max(0, left), reason: 'the line\'s credit is already used by other claims the provider carried' });
  }
  const tooMuch = tooMuchFor(on);
  if (tooMuch !== null) return tooMuch;
  const entryText = (ctx.store.db.prepare('SELECT description FROM journal_entry WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, wjp.posted_entry_id) as { description: string } | undefined)?.description ?? null;
  const advances = ctx.store.db
    .prepare('SELECT id, amount_minor, paid_on FROM payroll_advances WHERE workspace_id = ? AND employee_id = ? AND paid_on <= ? ORDER BY paid_on, id')
    .all(ctx.workspaceId, claim.employee_id, wjp.entry_date) as { id: string; amount_minor: number; paid_on: string }[];
  const shown = {
    wageJournal: { wageJournalPostId: wjp.id, entryDate: wjp.entry_date, entryText, lineCreditMinor: line.credit_minor, lineLeftMinor: left },
    advancesOfPerson: advances.map((a) => ({ advanceId: a.id, amountMinor: a.amount_minor, paidOn: a.paid_on })),
    advanceDeductedByProvider: getSetting<boolean>(ctx, 'payroll.advance_deducted_by_provider') === true,
  };
  if (input.payerConfirmed !== true || reason === '') {
    return err('claim_payer_unconfirmed', {
      claimId: claim.id,
      reason: 'a person confirms that this wage journal line is the provider carrying this claim (payerConfirmed:true and a reason): the same line may be the deduction of an advance',
      ...shown,
    });
  }
  return { ...base, accountId: on.accountId, kind, amountMinor: input.amountMinor, entryId: wjp.posted_entry_id, wageJournalPostId: wjp.id, journalLineId: line.id, payerConfirmed: true, reason, shown };
}

/**
 * Preview, then (with `confirm:true`) record one settlement of a net-pay claim. A person's act: a governed seat (the
 * agent, a token, a plugin) is refused `person_only` (the claim touches a wage; L14 decides any agent path).
 */
export function payrollClaimSettle(ctx: WorkspaceContext, input: PayrollClaimSettleInput): Result {
  const held = ctx.capabilities.assert('hr.payroll');
  if (!held.ok) return held;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey === '') return err('invalid_input', { field: 'idempotencyKey' });
  if (isGovernedSeat(ctx.store, ctx.actor)) return err('person_only', { reason: 'a person settles a claim on a wage; an agent may list it' });
  if (input.kind === 'offset_by_run') return err('invalid_input', { field: 'kind', reason: 'offset_by_run is written only by a net-pay run that offsets the claim' });
  if (!SETTLE_KINDS_BY_VERB.includes(input.kind as ClaimMoveKind)) return err('invalid_input', { field: 'kind', allowed: SETTLE_KINDS_BY_VERB });
  if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) return err('invalid_amount', { field: 'amountMinor', reason: 'a positive amount in Rappen' });
  if (input.payerConfirmed !== undefined && typeof input.payerConfirmed !== 'boolean') return err('invalid_input', { field: 'payerConfirmed' });
  // A real day, so the preview refuses what the posting would (2026-02-30).
  if (input.date !== undefined && (typeof input.date !== 'string' || !isCalendarDay(input.date))) return err('invalid_input', { field: 'date', reason: 'YYYY-MM-DD' });
  if (input.expectOpenMinor !== undefined && (!Number.isInteger(input.expectOpenMinor) || input.expectOpenMinor < 0)) return err('invalid_input', { field: 'expectOpenMinor', reason: 'an open amount in Rappen' });

  const scopedKey = JSON.stringify(['payroll_claim_settle', input.idempotencyKey]);
  if (input.confirm === true) {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, 'payroll_claim_settle');
    if (replayed !== undefined) return replayed;
  }
  if (input.kind === 'set_off' || input.kind === 'set_off_undo') return settleBySetOff(ctx, { ...input, kind: input.kind }, scopedKey);

  const claim = readClaim(ctx, input.claimId);
  if (claim === undefined) return err('claim_unknown', { claimId: input.claimId ?? null });
  const evaluate = (): { plan: SettlePlan; state: ClaimState } | Result => {
    const st = claimStateWithWriteoffs(ctx, claim.id);
    const { writeoffEntryIds, ...state } = st;
    // R-L20: a repayment after a write-off is recorded by reversing the write-off first (R-L28: paid_in and
    // provider_carried alike), never by a bank booking; the refusal says so whenever a write-off stands.
    const reverseFirst =
      (input.kind === 'paid_in' || input.kind === 'provider_carried') && state.writtenOffMinor > 0
        ? { writeoffEntryIds, hint: `a write-off stands on this claim: reverse it with reverse_entry (${writeoffEntryIds.join(', ')}), then record ${input.kind}` }
        : {};
    if (input.kind === 'refunded') {
      // An excess write-off is never owed, so refunded never accepts it (R-L20).
      if (input.amountMinor > state.owedMinor) {
        return err('refund_exceeds_owed', { claimId: claim.id, owedMinor: state.owedMinor, amountMinor: input.amountMinor, ...(state.excessWriteoffMinor > 0 ? { excessWriteoffMinor: state.excessWriteoffMinor } : {}) });
      }
    } else {
      if (state.openMinor <= 0) return err('claim_settled', { claimId: claim.id, openMinor: state.openMinor, ...reverseFirst });
      if (input.amountMinor > state.openMinor) return err('settle_exceeds_open', { claimId: claim.id, openMinor: state.openMinor, amountMinor: input.amountMinor, ...reverseFirst });
    }
    // The caller decided on another open amount: nothing is recorded on a figure that is no longer true.
    if (input.expectOpenMinor !== undefined && input.expectOpenMinor !== state.openMinor) {
      return err('claim_open_changed', { claimId: claim.id, openMinor: state.openMinor, expectOpenMinor: input.expectOpenMinor });
    }
    const plan = planSettlement(ctx, claim, input);
    if ('ok' in plan) return plan;
    return { plan, state };
  };
  /** The state after the move (the person's money, or the write-off, moves by the amount). */
  const after = (st: ClaimState, kind: ClaimMoveKind, amount: number): ClaimState =>
    claimFigures(
      st.claimedMinor,
      st.moneyMinor + (kind === 'refunded' ? -amount : kind === 'written_off' ? 0 : amount),
      st.writtenOffMinor + (kind === 'written_off' ? amount : 0),
    );
  const first = evaluate();
  if ('ok' in first) return first;
  const firstAfter = after(first.state, first.plan.kind, first.plan.amountMinor);
  const preview = {
    claimId: claim.id,
    employeeId: claim.employee_id,
    claimMonth: claim.claim_month,
    claimKind: claimKindOf(ctx, claim),
    rfReference: claim.rf_reference,
    kind: first.plan.kind,
    amountMinor: first.plan.amountMinor,
    openMinor: first.state.openMinor,
    openAfterMinor: firstAfter.openMinor,
    ...(first.plan.kind === 'refunded' ? { owedMinor: first.state.owedMinor, owedAfterMinor: firstAfter.owedMinor } : {}),
    ...first.plan.shown,
    ...(first.plan.entryId !== null ? { entryId: first.plan.entryId } : {}),
    ...(first.plan.journalLineId !== null ? { journalLineId: first.plan.journalLineId } : {}),
    ...(first.plan.posting !== null
      ? {
          posting: [
            { accountNumber: first.plan.posting.debitAccountNumber, debitMinor: first.plan.amountMinor },
            { accountNumber: first.plan.posting.creditAccountNumber, creditMinor: first.plan.amountMinor },
          ],
          entryDate: first.plan.posting.date,
        }
      : {}),
  };
  if (input.confirm !== true) return ok({ preview, ...(first.plan.warnings.length > 0 ? { warnings: first.plan.warnings } : {}) });

  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, 'payroll_claim_settle', () => {
      // Read again inside the transaction: the open amount and the entry's free credit are what they are NOW.
      const again = evaluate();
      if ('ok' in again) throw new SettleAbort(again);
      const plan = again.plan;
      const moveId = ctx.ids.next('pcm');
      const at = ctx.clock.now();
      let entryId = plan.entryId;
      if (plan.posting !== null) {
        const posted = postEventInternalChecked(
          ctx,
          'net claim settled',
          {
            date: plan.posting.date,
            description: plan.posting.description,
            lines: [
              { account: plan.posting.debitAccountId, debit: plan.amountMinor },
              { account: plan.posting.creditAccountId, credit: plan.amountMinor },
            ],
            source: CLAIM_SOURCE,
            idempotencyKey: `payroll_claim_settle:${moveId}`,
          },
          'payroll_claim_settle_internal',
        );
        if (!posted.ok) throw new SettleAbort(posted);
        entryId = (posted as unknown as { entryId: string }).entryId;
      }
      ctx.store.db
        .prepare(
          `INSERT INTO payroll_net_claim_moves
             (id, workspace_id, claim_id, kind, amount_minor, entry_id, run_id, wage_journal_post_id, journal_line_id, bank_txn_id,
              payer_confirmed, reason, actor, idempotency_key, created_at, account_id)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          moveId, ctx.workspaceId, claim.id, plan.kind, plan.amountMinor, entryId as string, plan.wageJournalPostId, plan.journalLineId, plan.bankTxnId,
          plan.payerConfirmed ? 1 : 0, plan.reason, ctx.actor, input.idempotencyKey, at, plan.accountId,
        );
      ctx.audit.record({ entityKind: 'payroll_net_claim_move', entityId: moveId, action: 'create', actor: ctx.actor, at });
      const done = after(again.state, plan.kind, plan.amountMinor);
      return ok({
        moveId,
        ...preview,
        openMinor: again.state.openMinor,
        openAfterMinor: done.openMinor,
        ...(plan.kind === 'refunded' ? { owedMinor: again.state.owedMinor, owedAfterMinor: done.owedMinor } : {}),
        ...(entryId !== null ? { entryId } : {}),
        ...(plan.warnings.length > 0 ? { warnings: plan.warnings } : {}),
      });
    });
  } catch (e) {
    if (e instanceof SettleAbort) return e.result;
    throw e;
  }
}

// --- list_payroll_net_claims ------------------------------------------------------------------------------------

/** Every net-pay claim with its lines, moves and derived numbers, newest first. Requires hr.payroll. */
export function listPayrollNetClaims(ctx: WorkspaceContext, raw: { employeeId?: unknown; openOnly?: unknown; month?: unknown } = {}): Result {
  const held = ctx.capabilities.assert('hr.payroll');
  if (!held.ok) return held;
  if (raw.employeeId !== undefined && typeof raw.employeeId !== 'string') return err('invalid_input', { field: 'employeeId' });
  if (raw.openOnly !== undefined && typeof raw.openOnly !== 'boolean') return err('invalid_input', { field: 'openOnly' });
  if (raw.month !== undefined && (typeof raw.month !== 'string' || !/^\d{4}-\d{2}$/.test(raw.month))) return err('invalid_input', { field: 'month', reason: 'YYYY-MM' });
  const where = ['workspace_id = ?'];
  const args: unknown[] = [ctx.workspaceId];
  if (raw.employeeId !== undefined) {
    where.push('employee_id = ?');
    args.push(raw.employeeId);
  }
  if (raw.month !== undefined) {
    where.push('claim_month = ?');
    args.push(raw.month);
  }
  const rows = ctx.store.db.prepare(`SELECT * FROM payroll_net_claims WHERE ${where.join(' AND ')} ORDER BY claim_month DESC, created_at DESC, id DESC`).all(...args) as ClaimRow[];
  const setOffOn = getSetting<string>(ctx, 'payroll.claim_set_off') === 'same_person';
  const advanceNumber = getSetting<string>(ctx, 'payroll.advance_account');
  const claims = rows
    .map((c) => {
      const { writeoffEntryIds, ...st } = claimStateWithWriteoffs(ctx, c.id);
      const moves = movesOf(ctx, c.id);
      const warnings: Record<string, unknown>[] = [];
      // R-L18, R-L20: what is owed to the person is named here; under payroll.claim_overpaid = pay_with_next_run the
      // person's next net-pay run pays it (`payout.ts`), under hold (default) a person does.
      if (st.owedMinor > 0) warnings.push({ code: 'claim_overpaid', owedMinor: st.owedMinor, hint: 'the person\'s money exceeds the claim: the person is owed the difference; pay it and record refunded' });
      // R-L20: a standing write-off beyond what the person's money left of the claim; never owed, never paid.
      if (st.excessWriteoffMinor > 0) {
        // R-L28 (r8 LOW b): reversing the write-off also re-opens the part it rightly absorbed; that part is named.
        const writeOffAgain = st.writtenOffMinor - st.excessWriteoffMinor;
        warnings.push({
          code: 'claim_writeoff_excess',
          excessWriteoffMinor: st.excessWriteoffMinor,
          writeOffAgainMinor: writeOffAgain,
          writeoffEntryIds,
          hint:
            writeOffAgain > 0
              ? `a write-off stands beyond what remains of the claim: reverse the write-off with reverse_entry, then write off again the ${writeOffAgain} Rappen it rightly absorbed if they are still lost (after recording any money that came in)`
              : 'a write-off stands beyond what remains of the claim: reverse the write-off with reverse_entry',
        });
      }
      if (moves.some((m) => m.kind === 'paid_in' && m.payer_confirmed === 1 && moveStands(ctx, m))) warnings.push({ code: 'claim_reference_missing', rfReference: c.rf_reference });
      const apart = claimApart(ctx, c.id);
      if (apart !== null) {
        warnings.push({
          code: 'claim_accounts_apart',
          ...apart,
          rfReference: c.rf_reference,
          hint: 'the claim was booked on one account and settled on another: book the transfer yourself with post_entry (source manual, ref = rfReference, these two accounts only); nothing is posted by itself, and reversing that entry brings this note back',
        });
      }
      const fell = setOffBasisFell(ctx, c.id);
      if (fell !== null) warnings.push(fell);
      const given = setOffsGivenBy(ctx, c.id);
      // L4: how the owed amount splits, only for a book that uses set-offs (every other answer stays as it was).
      const parts = setOffOn || given.length > 0 ? owedParts(sumEvents(claimEvents(ctx, c.id))) : null;
      // R-L89: named only when the claim stands elsewhere than where a new one would be booked today.
      const standsOn = st.openMinor > 0 ? claimBalances(ctx, c.id, 'open').map((b) => accountNumberOf(ctx, b.accountId)) : [];
      return {
        claimId: c.id,
        employeeId: c.employee_id,
        claimMonth: c.claim_month,
        kind: claimKindOf(ctx, c),
        rfReference: c.rf_reference,
        ...st,
        ...(parts !== null && parts.owedMinor > 0 ? { owedWagePartMinor: parts.wagePartMinor, owedSetOffPartMinor: parts.setOffPartMinor } : {}),
        ...(standsOn.some((n) => n !== advanceNumber) ? { accountNumbers: standsOn } : {}),
        lines: linesOf(ctx, c.id).map((l) => ({
          lineId: l.id,
          lineKind: l.line_kind,
          ...(l.run_id !== null ? { runId: l.run_id } : { claimRunId: l.claim_run_id }),
          runEntryId: l.run_entry_id,
          netMinor: l.net_minor,
          stands: live(ctx, l.run_entry_id),
        })),
        moves: moves.map((m) => ({
          moveId: m.id,
          kind: m.kind,
          amountMinor: m.amount_minor,
          entryId: m.entry_id,
          stands: moveStands(ctx, m),
          ...(m.kind === 'set_off' ? { fromClaimId: m.from_claim_id, date: m.move_date, declaredOn: m.declared_on } : {}),
          ...(m.kind === 'set_off_undo' ? { undoMoveId: m.undoes_move_id, date: m.move_date } : {}),
          ...(m.run_id !== null ? { runId: m.run_id } : {}),
          ...(m.wage_journal_post_id !== null ? { wageJournalPostId: m.wage_journal_post_id, journalLineId: m.journal_line_id } : {}),
          ...(m.bank_txn_id !== null ? { bankTxnId: m.bank_txn_id } : {}),
          payerConfirmed: m.payer_confirmed === 1,
          actor: m.actor,
          createdAt: m.created_at,
        })),
        ...(given.length > 0
          ? { setOffsGiven: given.map((m) => ({ moveId: m.id, claimId: m.claim_id, amountMinor: m.amount_minor, date: m.move_date, declaredOn: m.declared_on, stands: moveStands(ctx, m) })) }
          : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
        createdAt: c.created_at,
      };
    })
    .filter((c) => raw.openOnly !== true || c.openMinor > 0);
  const pairs = setOffPairs(ctx, claims.map((c) => c.employeeId));
  return ok({ claims, totalOpenMinor: claims.reduce((n, c) => n + c.openMinor, 0), ...(pairs.length > 0 ? { warnings: pairs } : {}) });
}

// --- One person's amount under summary (r7 LOW i) ---------------------------------------------------------------

/**
 * Whether an entry's claim lines are ONE person's amount (US-Q02.9 "One person's amount under summary"): a net-pay run
 * or a claim-only run that carries exactly one person (its 1140 debit is that person's negative net), or a write-off
 * entry (its two lines are one claim's amount). The lookup the one-person note (`access.restricted_single_person_note`,
 * A24 US-A24.10) reads by entry id, as it reads `payroll_advances.entry_id` for an advance. Read only, §H-TENANT.
 */
export function claimOnePersonEntry(ctx: WorkspaceContext, entryId: string): boolean {
  const carried = ctx.store.db
    .prepare('SELECT COUNT(DISTINCT employee_id) AS n FROM payroll_net_claim_lines WHERE workspace_id = ? AND run_entry_id = ?')
    .get(ctx.workspaceId, entryId) as { n: number };
  if (carried.n === 1) return true;
  return ctx.store.db.prepare("SELECT 1 FROM payroll_net_claim_moves WHERE workspace_id = ? AND entry_id = ? AND kind = 'written_off'").get(ctx.workspaceId, entryId) !== undefined;
}
