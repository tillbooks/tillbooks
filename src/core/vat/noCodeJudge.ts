/**
 * What `vat_no_code_state` would write, or why not, without writing: the judge the act itself runs (`./noCode.ts`), a proposal passes
 * before it is filed, and the approval card reads its words from. Apart from `./noCode.ts`, because the queue of proposals
 * (`../agent/draftedActions.ts`) loads it and must not pull in the checklists.
 * §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { bankPayeeOf, codeQuestionOf, payeeReader, standingNoCode, statedPayeeOf } from './missingCode.js';
import type { NoCodeStatement } from './missingCode.js';

export interface VatNoCodeInput {
  entryId?: unknown;
  scope?: unknown;
  accountId?: unknown;
  takeBack?: unknown;
  reason?: unknown;
  idempotencyKey: unknown;
}

export const NO_CODE_TOOL = 'vat_no_code_state';
export const NO_CODE_SCOPES = ['entry', 'supplier'] as const;
export const NO_CODE_REASON_MAX = 200;

export interface NoCodeRow extends NoCodeStatement {
  readonly takenBackBy: string | null;
  readonly takenBackAt: string | null;
}

export interface Booking {
  readonly date: string;
  readonly number: string | null;
  readonly reversed: number;
}
export const BOOKING_SQL = `SELECT e.date,
    (SELECT n.display FROM journal_entry_number n WHERE n.workspace_id = e.workspace_id AND n.entry_id = e.id) AS number,
    EXISTS (SELECT 1 FROM journal_entry r WHERE r.workspace_id = e.workspace_id AND r.reverses_entry_id = e.id) AS reversed
    FROM journal_entry e WHERE e.workspace_id = ? AND e.id = ?`;

export function rowOf(ctx: WorkspaceContext, id: string): NoCodeRow | undefined {
  return allRows(ctx).find((s) => s.id === id);
}

export function allRows(ctx: WorkspaceContext): NoCodeRow[] {
  return ctx.store.db
    .prepare(
      `SELECT s.id, s.scope, s.entry_id AS entryId, s.account_id AS accountId, s.bank_txn_id AS bankTxnId, s.reason, s.actor AS by, s.recorded_at AS at,
              w.actor AS takenBackBy, w.recorded_at AS takenBackAt
         FROM vat_no_code_statement s
         LEFT JOIN vat_no_code_statement w ON w.workspace_id = s.workspace_id AND w.withdraws = s.id
        WHERE s.workspace_id = ? AND s.action = 'stated'
        ORDER BY s.rowid DESC`,
    )
    .all(ctx.workspaceId) as unknown as NoCodeRow[];
}

/** What a call would write, or why not. Writes nothing. */
interface Word {
  readonly action: 'stated' | 'withdrawn';
  readonly scope: 'entry' | 'supplier';
  readonly entryId: string;
  readonly accountId: string | null;
  readonly bankTxnId: string | null;
  readonly withdraws: string | null;
}
export type Judged = { readonly done: Result } | { readonly word: Word; readonly key: string; readonly request: string; readonly reason: string | null };

/** The refusals of `vat_no_code_state`, for a proposal before it is filed. */
export function prevalidateVatNoCode(ctx: WorkspaceContext, input: VatNoCodeInput): Result | undefined {
  const judged = judge(ctx, input);
  return 'done' in judged && !judged.done.ok ? judged.done : undefined;
}

/**
 * What a proposal names, in words, for the card of whoever approves it: the booking, and for a supplier the name and the account. As it
 * stands now, also when there is nothing left to say; what names nothing here is left out.
 */
export function noCodeWordLabels(ctx: WorkspaceContext, input: Readonly<Record<string, unknown>>): Record<string, string> {
  const { db } = ctx.store;
  const bookingOf = (id: string): Booking | undefined => db.prepare(BOOKING_SQL).get(ctx.workspaceId, id) as unknown as Booking | undefined;
  const inWords = (b: Booking): string => [b.number, b.date].filter((x) => x !== null).join(' · ');
  const whom = (entry: string, payee: { readonly name: string } | null, accountId: string | undefined): string | null => {
    const account = db.prepare('SELECT number, name FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, accountId ?? '') as { number: string; name: string } | undefined;
    return payee === null || account === undefined ? null : [payeeReader(ctx)(entry) ? payee.name : null, `${account.number} ${account.name}`].filter((x) => x !== null).join(' · ');
  };
  if (typeof input.takeBack === 'string') {
    const row = rowOf(ctx, input.takeBack);
    const booking = row === undefined ? undefined : bookingOf(row.entryId);
    if (row === undefined || booking === undefined) return {};
    return { takeBack: (row.bankTxnId === null ? null : whom(row.entryId, statedPayeeOf(ctx, row.bankTxnId), row.accountId ?? undefined)) ?? inWords(booking) };
  }
  const id = input.entryId;
  const booking = typeof id === 'string' ? bookingOf(id) : undefined;
  if (typeof id !== 'string' || booking === undefined) return {};
  const costs = codeQuestionOf(ctx, id, booking.date)?.costs ?? [];
  const supplier = input.scope !== 'supplier' ? null : whom(id, bankPayeeOf(ctx, id), typeof input.accountId === 'string' ? input.accountId : costs[0]?.accountId);
  return { entryId: inWords(booking), ...(supplier === null ? {} : { scope: supplier }) };
}

export function judge(ctx: WorkspaceContext, input: VatNoCodeInput): Judged {
  const refuse = (code: string, details: Record<string, unknown>): Judged => ({ done: err(code, details) });
  const key = input.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return refuse('invalid_input', { field: 'idempotencyKey' });
  for (const field of ['entryId', 'accountId', 'takeBack', 'reason'] as const) {
    const v = input[field];
    if (v !== undefined && v !== null && (typeof v !== 'string' || (v === '' && field !== 'reason'))) return refuse('invalid_input', { field, expected: 'string' });
  }
  const entryId = (input.entryId as string | null | undefined) ?? null;
  const accountId = (input.accountId as string | null | undefined) ?? null;
  const takeBack = (input.takeBack as string | null | undefined) ?? null;
  if (input.scope !== undefined && !(NO_CODE_SCOPES as readonly unknown[]).includes(input.scope)) return refuse('invalid_input', { field: 'scope', expected: NO_CODE_SCOPES.join(' or ') });
  if (takeBack !== null && (entryId !== null || accountId !== null || input.scope !== undefined)) return refuse('invalid_input', { field: 'takeBack', hint: 'takeBack names a statement, nothing else goes with it but a reason' });
  if (takeBack === null && entryId === null) return refuse('invalid_input', { field: 'entryId', hint: 'the booking it is said on, or takeBack with a statementId' });
  const scope = takeBack === null ? ((input.scope as (typeof NO_CODE_SCOPES)[number] | undefined) ?? 'entry') : null;
  if (scope === 'entry' && accountId !== null) return refuse('invalid_input', { field: 'accountId', hint: 'only with scope supplier: for one booking it holds for all its costs without a code' });
  const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : null;
  if (reason !== null && reason.length > NO_CODE_REASON_MAX) return refuse('invalid_input', { field: 'reason', maxLength: NO_CODE_REASON_MAX });

  const request = JSON.stringify({ entryId, scope, accountId, takeBack, reason });
  const used = ctx.store.db.prepare('SELECT request FROM vat_no_code_statement WHERE workspace_id = ? AND idempotency_key = ?').get(ctx.workspaceId, key) as { request: string } | undefined;
  if (used !== undefined && used.request !== request) return refuse('idempotency_key_conflict', { idempotencyKey: key, reason: 'this key already recorded another statement; a retry must repeat the same request' });
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, NO_CODE_TOOL);
  if (replayed !== undefined) return { done: replayed };

  const write = (word: Word): Judged => ({ word, key, request, reason });

  if (takeBack !== null) {
    const row = rowOf(ctx, takeBack);
    if (row === undefined) return refuse('statement_not_found', { field: 'takeBack', statementId: takeBack });
    if (row.takenBackAt !== null) return refuse('already_taken_back', { statementId: takeBack });
    return write({ action: 'withdrawn', scope: row.scope, entryId: row.entryId, accountId: row.accountId, bankTxnId: row.bankTxnId, withdraws: row.id });
  }

  const id = entryId as string;
  const entry = ctx.store.db.prepare("SELECT date FROM journal_entry WHERE workspace_id = ? AND id = ? AND status = 'posted'").get(ctx.workspaceId, id) as { date: string } | undefined;
  if (entry === undefined) return refuse('entry_not_found', { field: 'entryId', entryId: id });
  // As the step of its period asks: a booking taken back only later still lacks its answer there.
  const question = codeQuestionOf(ctx, id, entry.date);
  if (question === undefined) return refuse('nothing_to_answer', { entryId: id, reason: 'this booking has no cost that waits for a MWST code' });
  if (question.costs.length === 0) return refuse('income_needs_a_code', { entryId: id, reason: 'income without a code is corrected, not answered: a code without tax says that it has none' });

  if (scope === 'entry') {
    if (question.costs.every((c) => c.statementId !== null)) return refuse('already_stated', { entryId: id, statementIds: [...new Set(question.costs.map((c) => c.statementId))] });
    return write({ action: 'stated', scope: 'entry', entryId: id, accountId: null, bankTxnId: null, withdraws: null });
  }
  if (accountId === null && question.costs.length > 1) return refuse('account_required', { field: 'accountId', accountIds: question.costs.map((c) => c.accountId) });
  const account = accountId ?? (question.costs[0]!.accountId as string);
  if (!question.costs.some((c) => c.accountId === account)) return refuse('nothing_to_answer', { field: 'accountId', entryId: id, accountId: account, accountIds: question.costs.map((c) => c.accountId) });
  const payee = bankPayeeOf(ctx, id);
  if (payee === null) return refuse('no_supplier', { entryId: id, reason: 'no single name of whom the bank paid stands on this booking: answer for this booking alone' });
  const refund = ctx.store.db.prepare('SELECT 1 FROM journal_line WHERE entry_id = ? AND account_id = ? AND tax_code IS NULL AND base_credit_minor > 0 LIMIT 1').get(id, account);
  if (refund !== undefined) return refuse('not_a_cost', { entryId: id, accountId: account, reason: 'money came back on this account: answer for this booking alone' });
  const same = standingNoCode(ctx).find((s) => s.scope === 'supplier' && s.accountId === account && statedPayeeOf(ctx, s.bankTxnId as string)?.key === payee.key);
  if (same !== undefined) return refuse('already_stated', { entryId: id, statementIds: [same.id] });
  return write({ action: 'stated', scope: 'supplier', entryId: id, accountId: account, bankTxnId: payee.bankTxnId, withdraws: null });
}
