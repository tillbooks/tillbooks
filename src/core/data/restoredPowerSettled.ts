/**
 * G04 item 18: a right of the agent that a restore switched off is decided once a person says something about it, on whatever
 * page they say it. The writers of a right call this in their own transaction, so a right switched on and later off again is
 * the person's last word and never comes back as an open question (critic F4). An agent settles nothing: the list is for a
 * person to read.
 *
 * The grant of a booking rule and a Dauerbuchung need no call: `isOff` (`./restoredPowers.ts`) sees the later row, which goes
 * wherever the list goes. The dial needs one although its row says it too: that row stays behind when a company is copied.
 */
import { isGovernedSeat } from '../access/capability.js';
import type { WorkspaceContext } from '../context.js';

export function settleRestoredPower(ctx: WorkspaceContext, kind: 'setting' | 'dial' | 'series' | 'grounding' | 'automation', ref: string, as: (wasJson: string | null) => 'on' | 'left_off' | { on: unknown }): void {
  const open = ctx.store.db.prepare('SELECT id, was_json FROM restored_agent_power WHERE workspace_id = ? AND kind = ? AND ref = ? AND settled_at IS NULL').all(ctx.workspaceId, kind, ref) as {
    id: string;
    was_json: string | null;
  }[];
  if (open.length === 0 || isGovernedSeat(ctx.store, ctx.actor)) return;
  for (const row of open) {
    const said = as(row.was_json);
    if (typeof said === 'string') markSettled(ctx, row.id, said, ctx.clock.now());
    else markSettled(ctx, row.id, 'on', ctx.clock.now(), said.on);
  }
}

/** `value`: what it was switched on with, when that is not what the backup had (option C: an edited value is told as switched on). */
export function markSettled(ctx: WorkspaceContext, id: string, as: 'on' | 'left_off', at: string, value?: unknown): void {
  const json = value === undefined ? null : JSON.stringify(value);
  ctx.store.db
    .prepare(
      `UPDATE restored_agent_power SET settled_at = ?, settled_as = ?, settled_by = ?, settled_json = CASE WHEN ? = was_json THEN NULL ELSE ? END, refused_json = NULL
        WHERE workspace_id = ? AND id = ? AND settled_at IS NULL`,
    )
    .run(at, as, ctx.actor, json, json, ctx.workspaceId, id);
  ctx.audit.record({ entityKind: 'restored_agent_power', entityId: id, action: 'update', actor: ctx.actor, at });
}

/** Settles a row unless the verb that switched the right on has done so already. */
export function settleOpenRow(ctx: WorkspaceContext, id: string, as: 'on' | 'left_off', value: unknown): void {
  const open = ctx.store.db.prepare('SELECT 1 FROM restored_agent_power WHERE workspace_id = ? AND id = ? AND settled_at IS NULL').get(ctx.workspaceId, id);
  if (open !== undefined) markSettled(ctx, id, as, ctx.clock.now(), value);
}

/** Why a try to switch the right on was refused: the row stays open and says it, until the next try. */
export function noteRefusal(ctx: WorkspaceContext, id: string, why: { error: string; reason?: string }): void {
  ctx.store.db
    .prepare('UPDATE restored_agent_power SET refused_json = ? WHERE workspace_id = ? AND id = ? AND settled_at IS NULL')
    .run(JSON.stringify({ ...why, at: ctx.clock.now() }), ctx.workspaceId, id);
}
