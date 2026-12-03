/**
 * D239 pj-te-history: the change trail of a time entry. APPEND-ONLY: `recordTimeEvent` inserts, nothing in
 * this capability updates or deletes a `time_entry_event` row, and the trail outlives the entry it describes
 * (a deleted entry keeps its `deleted` row). Every row is stamped with the tenant (§H-TENANT).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';

export type TimeChanges = Record<string, [unknown, unknown]>;

export function recordTimeEvent(
  ctx: WorkspaceContext,
  entryId: string,
  action: string,
  changes: TimeChanges | null,
  reason: string | null = null,
): void {
  ctx.store.db
    .prepare('INSERT INTO time_entry_event (id, workspace_id, entry_id, at, actor, action, changes, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(
      ctx.ids.next('time_entry_event'),
      ctx.workspaceId,
      entryId,
      ctx.clock.now(),
      ctx.actor,
      action,
      changes === null || Object.keys(changes).length === 0 ? null : JSON.stringify(changes),
      reason !== null && reason.trim() !== '' ? reason : null,
    );
}

/** The fields that differ between two snapshots of an entry, as `{ field: [from, to] }`. */
export function diffFields(before: Record<string, unknown>, after: Record<string, unknown>, fields: readonly string[]): TimeChanges {
  const out: TimeChanges = {};
  for (const f of fields) {
    if (before[f] !== after[f]) out[f] = [before[f] ?? null, after[f] ?? null];
  }
  return out;
}

interface EventRow {
  id: string;
  entry_id: string;
  at: string;
  actor: string;
  action: string;
  changes: string | null;
  reason: string | null;
}

/** The `time_history` read: one entry's trail, oldest first. */
export function timeHistory(ctx: WorkspaceContext, input: { entryId?: string }): Result {
  if (typeof input.entryId !== 'string' || input.entryId.length === 0) return err('invalid_input', { field: 'entryId' });
  const rows = ctx.store.db
    .prepare('SELECT id, entry_id, at, actor, action, changes, reason FROM time_entry_event WHERE workspace_id = ? AND entry_id = ? ORDER BY at, id')
    .all(ctx.workspaceId, input.entryId) as EventRow[];
  return ok({
    entryId: input.entryId,
    events: rows.map((r) => ({
      id: r.id,
      at: r.at,
      actor: r.actor,
      action: r.action,
      changes: r.changes === null ? {} : (JSON.parse(r.changes) as TimeChanges),
      reason: r.reason,
    })),
  });
}
