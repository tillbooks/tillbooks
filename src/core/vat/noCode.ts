/**
 * `vat_no_code_state` and `vat_no_code_list` (gap chk-no-code): a person or an agent says that a cost has no MWST, for one
 * booking or for whom the bank paid on one cost account, and takes it back. It books nothing, changes no entry and moves
 * no figure of the return; it only answers the question `./missingCode.ts` asks.
 *
 * `supplier` holds for earlier and later bookings from the bank with the same printed name on the same account, for costs only:
 * money that came back from them asks again. Income is never answered here. One word at most stands for the same thing.
 * §H-TENANT on every query; §H-IDEMPOTENT: the key replays the stored answer, a key for another request refuses.
 */
import type { WorkspaceContext } from '../context.js';
import { describeActor } from '../checklists/runs.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { payeeReader, statedPayeeOf } from './missingCode.js';
import { allRows, BOOKING_SQL, judge, NO_CODE_TOOL, rowOf } from './noCodeJudge.js';
import type { Booking, NoCodeRow, VatNoCodeInput } from './noCodeJudge.js';

/** A statement without the name of its supplier: the answer of the act is kept and replayed to whoever repeats it, with or without the bank's right. */
function statementOf(ctx: WorkspaceContext, s: NoCodeRow): Record<string, unknown> {
  const { db } = ctx.store;
  const entry = db
    .prepare(BOOKING_SQL)
    .get(ctx.workspaceId, s.entryId) as unknown as Booking;
  const account = s.accountId === null ? null : db.prepare('SELECT id, number, name FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, s.accountId);
  return {
    statementId: s.id,
    scope: s.scope,
    entry: { entryId: s.entryId, number: entry.number, date: entry.date, reversed: entry.reversed === 1 },
    account: account ?? null,
    reason: s.reason,
    by: s.by,
    who: describeActor(ctx, s.by),
    at: s.at,
    stands: s.takenBackAt === null,
    takenBack: s.takenBackAt === null ? null : { by: s.takenBackBy, who: describeActor(ctx, s.takenBackBy as string), at: s.takenBackAt },
  };
}

/** Whom it is about, as this reader may see it now. */
function supplierOf(ctx: WorkspaceContext, s: NoCodeRow, mayRead: (entryId: string) => boolean): Record<string, unknown> {
  if (s.bankTxnId === null) return { supplier: null };
  return mayRead(s.entryId) ? { supplier: statedPayeeOf(ctx, s.bankTxnId)?.name ?? null } : { supplier: null, supplierHidden: true };
}

/** What was said, the newest first: what stands, or with `takenBack` everything. */
export function listVatNoCode(ctx: WorkspaceContext, input: { takenBack?: unknown }): Result {
  if (input.takenBack !== undefined && typeof input.takenBack !== 'boolean') return err('invalid_input', { field: 'takenBack', expected: 'boolean' });
  const mayRead = payeeReader(ctx);
  return ok({ statements: allRows(ctx).filter((s) => input.takenBack === true || s.takenBackAt === null).map((s) => ({ ...statementOf(ctx, s), ...supplierOf(ctx, s, mayRead) })) });
}

export function stateVatNoCode(ctx: WorkspaceContext, input: VatNoCodeInput): Result {
  return ctx.store.tx(() => {
    const judged = judge(ctx, input);
    if ('done' in judged) return judged.done;
    const { word, key, request, reason } = judged;
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, NO_CODE_TOOL, () => {
      const id = ctx.ids.next('vatnocode');
      const now = ctx.clock.now();
      ctx.store.db
        .prepare(
          `INSERT INTO vat_no_code_statement (id, workspace_id, action, scope, entry_id, account_id, bank_txn_id, withdraws, reason, request, idempotency_key, actor, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, ctx.workspaceId, word.action, word.scope, word.entryId, word.accountId, word.bankTxnId, word.withdraws, reason, request, key, ctx.actor, now);
      const statementId = word.withdraws ?? id;
      ctx.audit.record({ entityKind: 'vat_no_code_statement', entityId: statementId, action: word.action === 'stated' ? 'create' : 'archive', actor: ctx.actor, at: now });
      return ok({ statement: statementOf(ctx, rowOf(ctx, statementId) as NoCodeRow) });
    });
  });
}
