/**
 * A25 §11 (D315), `withdrawNote`: take a note back, and put it back.
 *
 * Nobody is asked to save, so a note is stored when its field is left, and there must be a way back from it. The event
 * the note came with stays as it is (append-only); this appends a row beside it that says the note is withdrawn, or
 * stands again. The latest row decides. Every read of notes leaves withdrawn ones out or names them apart; the review
 * status, the mark and the approval the note came with do not change.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';

export interface WithdrawNoteInput {
  /** The note's id, as `get_entry` lists it in `notes` and `withdrawnNotes`. */
  reviewId: string;
  /** false puts a withdrawn note back. Default true. */
  withdrawn?: boolean;
  idempotencyKey: string;
}

/** SQL: true when the note of the `entry_review` row `alias` is withdrawn (§H-TENANT through the row itself). */
export const noteWithdrawnSql = (alias: string): string =>
  `COALESCE((SELECT s.withdrawn FROM entry_review_note_state s
              WHERE s.workspace_id = ${alias}.workspace_id AND s.review_id = ${alias}.id
              ORDER BY s.rowid DESC LIMIT 1), 0) = 1`;

export function withdrawNote(ctx: WorkspaceContext, input: WithdrawNoteInput): Result {
  if (typeof input?.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  if (typeof input.reviewId !== 'string' || input.reviewId.length === 0) return err('invalid_input', { field: 'reviewId' });
  if (input.withdrawn !== undefined && typeof input.withdrawn !== 'boolean') return err('invalid_input', { field: 'withdrawn' });
  const withdrawn = input.withdrawn !== false;

  const row = ctx.store.db
    .prepare(
      `SELECT r.id, r.entry_id, r.reviewer, r.source FROM entry_review r
        WHERE r.workspace_id = ? AND r.id = ? AND r.comment IS NOT NULL AND r.comment <> ''`,
    )
    .get(ctx.workspaceId, input.reviewId) as { id: string; entry_id: string; reviewer: string | null; source: string } | undefined;
  if (row === undefined) return err('not_found', { reviewId: input.reviewId });
  // Words belong to who wrote them: somebody else's question is answered, never made to disappear.
  if (row.source !== 'manual' || row.reviewer !== ctx.actor) return err('not_own_note', { reviewId: row.id });

  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'withdraw_note', (): Result => {
    const now = ctx.store.db
      .prepare(`SELECT (${noteWithdrawnSql('r')}) AS withdrawn FROM entry_review r WHERE r.workspace_id = ? AND r.id = ?`)
      .get(ctx.workspaceId, row.id) as { withdrawn: number };
    if ((now.withdrawn === 1) === withdrawn) return ok({ reviewId: row.id, entryId: row.entry_id, withdrawn, changed: false });
    const at = ctx.clock.now();
    const id = ctx.ids.next('review_note');
    ctx.store.db
      .prepare('INSERT INTO entry_review_note_state (id, workspace_id, review_id, withdrawn, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, ctx.workspaceId, row.id, withdrawn ? 1 : 0, ctx.actor, at);
    ctx.audit.record({ entityKind: 'entry_review', entityId: row.id, action: withdrawn ? 'withdraw_note' : 'restore_note', actor: ctx.actor, at });
    return ok({ reviewId: row.id, entryId: row.entry_id, withdrawn, changed: true });
  });
}
