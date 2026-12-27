/**
 * G04 item 18: A RIGHT OF THE AGENT STANDS IN THE LIST AGAIN, OFF, the way back from a wrong click: from «Aus lassen», and from a right switched
 * on and taken back. It switches nothing on; the row is switched on by the same calls as before, with the same limits and rights.
 *
 * Append-only: the settled row stays, and a NEW one names the row the restore wrote (`reopens`). A booking rule and a Dauerbuchung keep, besides, which
 * grant or schedule was the newest at that moment (`seen_ref`), so a later one closes the row as it closes a restore's own.
 */
import { requiredCapabilitiesFor } from '../access/actionCapabilities.js';
import type { WorkspaceContext } from '../context.js';
import { requireString } from '../ledger/inputGuards.js';
import { err, ok, type Err, type Result } from '../result.js';
import { nameOf } from './restoredPowerChoices.js';
import { markSettled } from './restoredPowerSettled.js';
import { openPowerCount, openRowsOf, personOnly, standing, switchOnCall, toldRef, type OpenRow } from './restoredPowers.js';

const VERB = 'reopen_restored_agent_powers';

type Reopened = { readonly id: string } & ({ readonly ok: true; readonly listId: string; readonly alreadyOpen?: true } | { readonly ok: false; readonly refusal: Err });
type Row = OpenRow & { readonly settled_at: string | null };

/** The newest row of the right `id` once named, the restore's own or one opened since. */
function newestRow(ctx: WorkspaceContext, id: string): Row | undefined {
  return ctx.store.db
    .prepare(
      `SELECT p.id, p.kind, p.ref, p.was_json, p.refused_json, p.reopens, p.seen_ref, p.settled_at FROM restored_agent_power p
         JOIN restored_agent_power named ON named.workspace_id = p.workspace_id AND COALESCE(p.reopens, p.id) = COALESCE(named.reopens, named.id)
        WHERE p.workspace_id = ? AND named.id = ? ORDER BY p.rowid DESC`,
    )
    .get(ctx.workspaceId, id) as Row | undefined;
}

/**
 * Was the row decided in THIS company? What was decided before the backup came along settled, and what a restore names anew closes the older row
 * without a word in the chain; the chain itself comes along too, so only what stands behind this company's own restore counts.
 */
function decidedHere(ctx: WorkspaceContext, id: string): boolean {
  return (
    ctx.store.db
      .prepare(
        `SELECT 1 FROM audit_log WHERE workspace_id = ? AND entity_kind = 'restored_agent_power' AND entity_id = ? AND rowid > COALESCE((SELECT MAX(rowid) FROM audit_log
            WHERE workspace_id = ? AND entity_kind = 'workspace' AND action = 'import' AND entity_id LIKE '{"restoredFrom"%'), 0)`,
      )
      .get(ctx.workspaceId, id, ctx.workspaceId) !== undefined
  );
}

function reopen(ctx: WorkspaceContext, id: string, key: string): Reopened {
  const memo = JSON.stringify([VERB, key, id]);
  const before = ctx.store.recallIdempotent<Reopened>(ctx.workspaceId, memo, VERB);
  if (before !== undefined) return before;
  const refused = (refusal: Result): Reopened => ({ id, ok: false, refusal: refusal as Err });
  const db = ctx.store.db;
  const row = newestRow(ctx, id);
  if (row === undefined || (row.settled_at !== null && !decidedHere(ctx, row.id))) return refused(err('restored_power_unknown', { id, reason: 'no restore of this company put it in the list' }));
  const switchOn = switchOnCall(ctx, row);
  for (const right of requiredCapabilitiesFor(switchOn.verb, { ...switchOn.input })) {
    const held = ctx.capabilities.assert(right);
    if (!held.ok) return refused(held);
  }
  const name = (r: OpenRow): string => nameOf(db, ctx.workspaceId, r.kind, toldRef(db, ctx.workspaceId, r) ?? r.ref);
  const open = openRowsOf(db, ctx.workspaceId).find((r) => r.kind === row.kind && name(r) === name(row));
  if (open !== undefined) return ctx.store.rememberIdempotent<Reopened>(ctx.workspaceId, memo, VERB, () => ({ id, ok: true, listId: open.id, alreadyOpen: true }));
  const now = standing(db, ctx.workspaceId, row);
  if (now.is === 'on') return refused(err('restored_power_on', { id, reason: 'the agent has this right now; switch it off first' }));
  if (now.is === 'changed') return refused(err('restored_power_changed', { id, reason: 'what the right stood for was changed, removed or paused since' }));
  return ctx.store.rememberIdempotent<Reopened>(ctx.workspaceId, memo, VERB, () => {
    const at = ctx.clock.now();
    // Decided by a later grant or schedule alone, or switched by an agent: the older row says now that it was off.
    if (row.settled_at === null) markSettled(ctx, row.id, 'left_off', at);
    const listId = ctx.ids.next('rap');
    db.prepare('INSERT INTO restored_agent_power (id, workspace_id, kind, ref, was_json, created_at, reopens, seen_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      listId, ctx.workspaceId, row.kind, row.ref, row.was_json, at, row.reopens ?? row.id, now.seen,
    );
    ctx.audit.record({ entityKind: 'restored_agent_power', entityId: listId, action: 'reopen', actor: ctx.actor, at });
    return { id, ok: true, listId };
  });
}

/** `reopen_restored_agent_powers`: the inverse of «Aus lassen», answered one by one. A person's only. */
export function reopenRestoredAgentPowers(ctx: WorkspaceContext, input: { ids?: unknown; idempotencyKey?: unknown }): Result {
  const refused = personOnly(ctx);
  if (refused !== undefined) return refused;
  const capable = ctx.capabilities.assert('manage_settings');
  if (!capable.ok) return capable;
  if (!Array.isArray(input.ids) || input.ids.length === 0 || !input.ids.every((i) => typeof i === 'string')) return err('invalid_input', { field: 'ids' });
  const guard = requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const ids = [...new Set(input.ids as string[])];
  const items = ctx.store.tx(() => ids.map((id) => reopen(ctx, id, input.idempotencyKey as string)));
  const okCount = items.filter((i) => i.ok).length;
  return ok({ items, count: items.length, okCount, refusedCount: items.length - okCount, open: openPowerCount(ctx) });
}
