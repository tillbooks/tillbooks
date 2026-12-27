/**
 * A25 §11 (D311): approving SEVERAL entries in one act, and only the ones the reviewer had in front of them.
 *
 * NAMED BY ID, HELD TO WHAT WAS SEEN. Each entry comes with the `seen` token `review_checks` answered for it. Inside one
 * transaction every entry is read again: one whose token still matches is approved, one event each, exactly as
 * `approve_entry` writes it; one that was marked, commented, reversed or got another reason since is answered as
 * `changed` and nothing is written about it. An entry that arrived since is not named, so it is not touched. There is
 * no "approve all open".
 *
 * The posted entry itself never changes (§H-AUDIT: this module only appends to `entry_review`).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { appendApproval } from './approve.js';
import { checkedEntries } from './checks.js';
import { postedEntry } from './shared.js';

/** One act, one screen: more than this is several acts. */
export const APPROVE_ENTRIES_MAX = 500;

export interface ApproveEntriesInput {
  entries: readonly { entryId: string; seen: string }[];
  idempotencyKey: string;
}

interface Approved {
  readonly entryId: string;
  readonly reviewId: string;
  readonly status: 'approved';
  readonly alreadyReversed: boolean;
}
interface Skipped {
  readonly entryId: string;
  readonly reason: 'changed' | 'already_approved';
}

export function approveEntries(ctx: WorkspaceContext, input: ApproveEntriesInput): Result {
  const key = input?.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const asked: unknown = input.entries;
  if (!Array.isArray(asked) || asked.length === 0) return err('invalid_input', { field: 'entries', expected: 'a list of {entryId, seen}' });
  if (asked.length > APPROVE_ENTRIES_MAX) return err('invalid_input', { field: 'entries', max: APPROVE_ENTRIES_MAX });
  const seen = new Map<string, string>();
  for (const one of asked as { entryId?: unknown; seen?: unknown }[]) {
    if (typeof one?.entryId !== 'string' || one.entryId.length === 0) return err('invalid_input', { field: 'entries.entryId' });
    // Without it the act would approve something nobody claims to have looked at.
    if (typeof one.seen !== 'string' || one.seen.length === 0) return err('invalid_input', { field: 'entries.seen', entryId: one.entryId, hint: 'the seen token review_checks answered for this entry' });
    if (seen.has(one.entryId)) return err('invalid_input', { field: 'entries.entryId', entryId: one.entryId, hint: 'named twice' });
    seen.set(one.entryId, one.seen);
  }

  const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'approve_entries');
  if (replay !== undefined) {
    const before = replay as unknown as { approved: Approved[]; skipped: Skipped[] };
    const ids = [...before.approved, ...before.skipped].map((e) => e.entryId);
    if (ids.length !== seen.size || ids.some((id) => !seen.has(id))) {
      return err('idempotency_key_conflict', { idempotencyKey: key, reason: 'this key already approved a different list; a retry must repeat the same one' });
    }
    return replay;
  }

  for (const entryId of seen.keys()) {
    const entry = postedEntry(ctx, entryId);
    if (entry === undefined) return err('not_found', { entryId });
    if (entry.status !== 'posted') return err('not_posted', { entryId, status: entry.status });
  }

  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'approve_entries', (): Result => {
    const approved: Approved[] = [];
    const skipped: Skipped[] = [];
    const now = new Map(checkedEntries(ctx, 'id IN (SELECT value FROM json_each(?))', [JSON.stringify([...seen.keys()])]).map((e) => [e.entryId, e]));
    for (const [entryId, token] of seen) {
      const entry = now.get(entryId);
      if (entry?.status === 'approved') skipped.push({ entryId, reason: 'already_approved' });
      else if (entry === undefined || entry.seen !== token) skipped.push({ entryId, reason: 'changed' });
      else {
        const { row, alreadyReversed } = appendApproval(ctx, entryId, null);
        approved.push({ entryId, reviewId: row.id, status: 'approved', alreadyReversed });
      }
    }
    return ok({ approvedCount: approved.length, approved, skipped });
  });
}
