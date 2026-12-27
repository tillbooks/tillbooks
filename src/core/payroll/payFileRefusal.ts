/**
 * US-Q02.3 (H1, ERP-ERRORS-2312): A STORED WAGE FILE IS MONEY WHEN IT LEAVES AGAIN.
 *
 * `payroll_advance_post` and `payroll_net_pay` answer with a pain.001, and that answer is kept: for the verb's repeated
 * call, for the agent's repeated call and for a second approval of its proposal. Once the entry behind it is reversed,
 * the file would pay a wage the book no longer owes. So whoever hands the answer out again asks here first: it goes out
 * only while everything it pays still stands. The supplier's file has the same rule (`fileRefusal`, A18).
 *
 * Reads only. §H-TENANT: every statement names the workspace.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err, Result } from '../result.js';
import { isLiveNow } from '../ledger/reversalChain.js';

const HINT = 'the file is not handed out again; to pay, call again with a fresh idempotencyKey';

/** Why the stored answer of a wage payment is not handed out again, or null (also: it carries no file). */
export function storedPayFileRefusal(ctx: WorkspaceContext, answer: unknown): Err | null {
  if (answer === null || typeof answer !== 'object') return null;
  const { xmlBase64, runId, advanceId } = answer as { xmlBase64?: unknown; runId?: unknown; advanceId?: unknown };
  if (typeof xmlBase64 !== 'string') return null;
  const run = typeof runId === 'string';
  const named = run ? { runId } : { advanceId: advanceId ?? null };
  const row = ctx.store.db
    .prepare(`SELECT entry_id FROM ${run ? 'payroll_net_pay_runs' : 'payroll_advances'} WHERE workspace_id = ? AND id = ?`)
    .get(ctx.workspaceId, (run ? runId : advanceId) ?? null) as { entry_id: string } | undefined;
  if (row === undefined) return err('not_found', named);
  if (!isLiveNow(ctx, row.entry_id)) return err('entry_reversed', { ...named, entryId: row.entry_id, hint: HINT });
  if (!run) return null;
  // The file also carries the run's Spesen transfers, each its own payment: one reversed alone is owed again and is paid again.
  const reversed = ctx.store.db
    .prepare(
      `SELECT p.id FROM payroll_net_pay_claims l JOIN payment p ON p.workspace_id = l.workspace_id AND p.id = l.payment_id
        WHERE l.workspace_id = ? AND l.run_id = ? AND p.status = 'reversed' ORDER BY p.id`,
    )
    .all(ctx.workspaceId, runId as string) as { id: string }[];
  if (reversed.length === 0) return null;
  return err('payment_reversed', { ...named, paymentIds: reversed.map((p) => p.id), hint: 'the file also pays an expense claim whose payment was reversed; it is not handed out again. To pay the wages, reverse the run and pay it again with a fresh idempotencyKey' });
}

/**
 * The answer a wage verb kept for this call, file included, or undefined. A release (`releaseRequestId`) keeps its answer
 * in a scope of its own (`payout.ts`, `releaseKey`). Whoever hands it on asks `storedPayFileRefusal` first.
 */
export function storedPayFileAnswer(ctx: WorkspaceContext, verb: string, call: Record<string, unknown>): Result | undefined {
  const key = call['idempotencyKey'];
  if (typeof key !== 'string') return undefined;
  const scope = verb === 'payroll_net_pay' && typeof call['releaseRequestId'] === 'string' ? 'payroll_net_pay_release' : verb;
  return ctx.store.recallIdempotent<Result>(ctx.workspaceId, JSON.stringify([scope, key]), verb);
}
