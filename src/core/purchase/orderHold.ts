/**
 * D353 (D02 §7g, buy-hold): an order put on hold, with the reason, until somebody releases it.
 *
 * The hold is a mark beside the status, never a status: the order stays a draft, sent or received, and a release brings
 * it back exactly as it was. `purchasing.order_hold` says what a held order may not do, in one guard (`poHoldRefusal`)
 * read by every act that sends (`po_send`, `po_mail`, `po_amendment_apply`), receives (a goods receipt opened or posted)
 * or calls an agreement off. Closing the rest and cancelling stay possible: they end the order, they do not go on with
 * it. Off, the default, nothing can be held and an order held before is free. Books nothing, moves nothing.
 */

import { isGovernedSeat, samePerson } from '../access/capability.js';
import { automationFireOrigin } from '../access/accessWrite.js';
import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { poNotFound, readPo, runTx } from './poShared.js';
import type { PoRow } from './poShared.js';

const WRITE_CAP = 'manage_master_data';
const HOLD_SETTING = 'purchasing.order_hold';
const RELEASE_SETTING = 'purchasing.order_hold_release';
const TEXT_MAX = 500;

/** The orders that still go on: a closed or cancelled one has nothing to hold. */
const HOLDABLE = new Set(['draft', 'sent', 'received']);

type HoldMode = 'off' | 'send_and_receive' | 'send';

interface HoldColumns {
  on_hold?: number | null;
  hold_reason?: string | null;
  hold_at?: string | null;
  hold_by?: string | null;
}

function holdMode(ctx: WorkspaceContext): HoldMode {
  return getSetting<HoldMode>(ctx, HOLD_SETTING);
}

/** What the order view says of its hold; null: not held, holds are off, or the order is closed or cancelled. */
export function poHoldView(ctx: WorkspaceContext, po: PoRow): { reason: string | null; since: string | null; by: string | null; stopsReceipts: boolean } | null {
  const h = po as PoRow & HoldColumns;
  if (h.on_hold !== 1 || !HOLDABLE.has(po.status)) return null;
  const mode = holdMode(ctx);
  if (mode === 'off') return null;
  return { reason: h.hold_reason ?? null, since: h.hold_at ?? null, by: h.hold_by ?? null, stopsReceipts: mode === 'send_and_receive' };
}

/** The last release: when, by whom and with what note; null while held or never released. */
export function poReleaseView(po: PoRow): { note: string | null; at: string; by: string | null } | null {
  const h = po as PoRow & HoldColumns & { release_note?: string | null; release_at?: string | null; release_by?: string | null };
  return h.on_hold === 1 || !h.release_at ? null : { note: h.release_note ?? null, at: h.release_at, by: h.release_by ?? null };
}

/** THE one hold guard: null when the order may go on. `act` is what is about to happen. */
export function poHoldRefusal(ctx: WorkspaceContext, po: PoRow | undefined, act: 'send' | 'receive'): Result | null {
  if (po === undefined) return null;
  const held = poHoldView(ctx, po);
  if (held === null) {
    // A call-off goes out under its agreement: while that is held it is not sent, one already sent still arrives.
    const blanketId = (po as PoRow & { blanket_id?: string | null }).blanket_id;
    return act === 'send' && blanketId && HOLDABLE.has(po.status) ? poHoldRefusal(ctx, readPo(ctx, blanketId), 'send') : null;
  }
  if (act === 'receive' && !held.stopsReceipts) return null;
  return err('order_on_hold', { poId: po.id, kind: (po as PoRow & { kind?: string }).kind === 'blanket' ? 'blanket' : 'order', number: po.number, reason: held.reason, since: held.since });
}

function textOf(value: unknown, field: string): Result | { text: string | null } {
  if (value === undefined || value === null) return { text: null };
  if (typeof value !== 'string') return err('invalid_input', { field });
  const text = value.trim();
  if (text.length > TEXT_MAX) return err('text_too_long', { field, max: TEXT_MAX });
  return { text: text === '' ? null : text };
}

type Detail = (ctx: WorkspaceContext, poId: string) => Result;

function answer(ctx: WorkspaceContext, poId: string, detail: Detail, extra: Record<string, unknown>): Result {
  const d = detail(ctx, poId);
  return d.ok ? ok({ ...(d as unknown as Record<string, unknown>), ...extra }) : d;
}

/** Put an order on hold. The reason is what the next person reads, so it is required. */
export function poHold(ctx: WorkspaceContext, input: { poId?: string; reason?: unknown; idempotencyKey?: string }, detail: Detail): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const run = (): Result => {
    if (holdMode(ctx) === 'off') return err('setting_off', { setting: HOLD_SETTING });
    const po = readPo(ctx, input.poId);
    if (po === undefined) return poNotFound(input.poId);
    const reason = textOf(input.reason, 'reason');
    if (!('text' in reason)) return reason;
    if (reason.text === null) return err('reason_required', { poId: po.id, field: 'reason' });
    if (!HOLDABLE.has(po.status)) return err('invalid_transition', { poId: po.id, status: po.status, reason: 'not_holdable' });
    if ((po as PoRow & HoldColumns).on_hold === 1) return err('invalid_transition', { poId: po.id, reason: 'already_on_hold' });
    const at = ctx.clock.now();
    ctx.store.db
      .prepare('UPDATE purchase_order SET on_hold = 1, hold_reason = ?, hold_at = ?, hold_by = ?, release_note = NULL, release_at = NULL, release_by = NULL, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(reason.text, at, ctx.actor ?? null, at, ctx.workspaceId, po.id);
    ctx.audit.record({ entityKind: 'po', entityId: po.id, action: 'hold', actor: ctx.actor, at });
    return answer(ctx, po.id, detail, { heldPoId: po.id });
  };
  return runTx(ctx, 'po_hold', input.idempotencyKey, run);
}

/**
 * Release a held order. `purchasing.order_hold_release` says who: anyone who may edit orders, a person other than the
 * one who held it, or somebody who holds the money right. Under the last two only a person releases, never an
 * automation or an agent: either could act for the very person who held it.
 */
export function poRelease(ctx: WorkspaceContext, input: { poId?: string; note?: unknown; idempotencyKey?: string }, detail: Detail): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  const run = (): Result => {
    const po = readPo(ctx, input.poId);
    if (po === undefined) return poNotFound(input.poId);
    const h = po as PoRow & HoldColumns;
    if (!HOLDABLE.has(po.status)) return err('invalid_transition', { poId: po.id, status: po.status, reason: 'not_holdable' });
    if (h.on_hold !== 1) return err('invalid_transition', { poId: po.id, reason: 'not_on_hold' });
    const note = textOf(input.note, 'note');
    if (!('text' in note)) return note;
    const who = getSetting<string>(ctx, RELEASE_SETTING);
    if (who !== 'anyone' && (automationFireOrigin() !== null || isGovernedSeat(ctx.store, ctx.actor))) return err('person_only', { poId: po.id, setting: RELEASE_SETTING });
    if (who === 'approver') {
      const money = ctx.capabilities.assert('post');
      if (!money.ok) return money;
    }
    // A hold that names nobody cannot tell another person from the same one: it is not released blind.
    if (who === 'other_person' && (!h.hold_by || samePerson(ctx.store, ctx.workspaceId, h.hold_by, ctx.actor))) {
      return err('release_by_holder', { poId: po.id, setting: RELEASE_SETTING });
    }
    const at = ctx.clock.now();
    ctx.store.db
      .prepare('UPDATE purchase_order SET on_hold = 0, release_note = ?, release_at = ?, release_by = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
      .run(note.text, at, ctx.actor ?? null, at, ctx.workspaceId, po.id);
    ctx.audit.record({ entityKind: 'po', entityId: po.id, action: 'release', actor: ctx.actor, at });
    return answer(ctx, po.id, detail, { releasedPoId: po.id });
  };
  return runTx(ctx, 'po_release', input.idempotencyKey, run);
}
