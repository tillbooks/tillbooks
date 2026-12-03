/**
 * D235 critic m1: the attempt record of an order mail (`sales_order_send`, `delivery_note_notify`), the pattern of
 * `send_invoice` (A11-G1, `src/core/sales/invoice.ts`). The INTENT to call the transport is committed in its own
 * transaction BEFORE the call, keyed by the verb's scoped idempotency key, under a verb of its own:
 *  - the transport answers `{ok:false}` (nothing left): the record is cleared and the same key may try again;
 *  - the transport THROWS: the record stays `dispatching`, the outcome is unknown, and a retry with that key
 *    refuses `send_outcome_unknown` instead of mailing the customer twice. A person judges it; a fresh key is a
 *    new, deliberate send (as for an invoice);
 *  - the transport answers ok: the record moves to `transmitted` BEFORE the verb writes its own records (D235
 *    re-critic MINOR 2), so when those fail the retry with that key lands only the records and mails nothing.
 * A completed send replays its memoised result before this record is read. §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';

/** `artifactDocumentId`: the filed version that left, so a reconciling retry records exactly that one. */
export type SendAttempt = { phase: 'dispatching' | 'transmitted'; to: string; artifactDocumentId?: string };

/** The attempt verb of a send verb: its own idempotency scope, never the completed result's. */
const attemptVerb = (verb: string): string => `${verb}_attempt`;

/** The attempt a prior call left under this key, if any. */
export function readSendAttempt(ctx: WorkspaceContext, verb: string, scopedKey: string): SendAttempt | undefined {
  return ctx.store.recallIdempotent<SendAttempt>(ctx.workspaceId, scopedKey, attemptVerb(verb));
}

/**
 * Commit the attempt in its OWN transaction, outside the send's unit, so a throw after it cannot roll it back. The
 * intent (`dispatching`) is the send's own bookkeeping and never marks an approval's act as run (D165); the fact
 * that the mail left (`transmitted`) does, as `send_invoice`'s does.
 */
export function writeSendAttempt(ctx: WorkspaceContext, verb: string, scopedKey: string, attempt: SendAttempt): void {
  const scope = ctx.store.idempotencyScope(attemptVerb(verb));
  const write = () =>
    ctx.store.tx(() => {
      ctx.store.db.prepare('DELETE FROM idempotency WHERE workspace_id = ? AND verb = ? AND key = ?').run(ctx.workspaceId, scope, scopedKey);
      ctx.store.db
        .prepare('INSERT INTO idempotency (workspace_id, key, verb, result_json, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(ctx.workspaceId, scopedKey, scope, JSON.stringify(attempt), ctx.clock.now());
    });
  if (attempt.phase === 'transmitted') write();
  else ctx.store.withoutCommitMark(write);
}

/** Clear the intent: only after the transport said, definitively, that nothing was sent. */
export function clearSendAttempt(ctx: WorkspaceContext, verb: string, scopedKey: string): void {
  const scope = ctx.store.idempotencyScope(attemptVerb(verb));
  ctx.store.withoutCommitMark(() =>
    ctx.store.tx(() => {
      ctx.store.db.prepare('DELETE FROM idempotency WHERE workspace_id = ? AND verb = ? AND key = ?').run(ctx.workspaceId, scope, scopedKey);
    }),
  );
}

/** D165: a transport that threw may have sent, so an approval replaying the send counts as having run. */
export function markUnknownOutcome(ctx: WorkspaceContext): void {
  try {
    ctx.store.commitMarkNow();
  } catch {
    // The transport's own error is the one the caller sees.
  }
}

/**
 * Run the transport between the attempt record's write and its judgement: `{ok:false}` clears it, a throw leaves it
 * standing at `dispatching` (and rethrows), a success moves it to `transmitted` before the caller's records, for the
 * completed result to outrank once they land.
 */
export function sendWithAttempt<T extends { ok: boolean }>(
  ctx: WorkspaceContext,
  verb: string,
  scopedKey: string | undefined,
  to: string,
  transport: () => T,
  artifactDocumentId?: string,
): T {
  const ref = artifactDocumentId !== undefined ? { artifactDocumentId } : {};
  if (scopedKey !== undefined) writeSendAttempt(ctx, verb, scopedKey, { phase: 'dispatching', to, ...ref });
  let sent: T;
  try {
    sent = transport();
  } catch (e) {
    markUnknownOutcome(ctx);
    throw e;
  }
  if (scopedKey === undefined) return sent;
  if (!sent.ok) clearSendAttempt(ctx, verb, scopedKey);
  // D235 re-critic MINOR 2: it went out. Record that fact durably BEFORE the caller's records (send_invoice's order).
  else writeSendAttempt(ctx, verb, scopedKey, { phase: 'transmitted', to, ...ref });
  return sent;
}
