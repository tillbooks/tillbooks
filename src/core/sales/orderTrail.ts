/**
 * D03 US-D03.23: what a change of an order leaves in the audit log, and how the order's history reads it back. One format,
 * written and read here: `<kind>: <what> <old> > <new>, ...`. It names fields, line places, days and quantities, never a
 * text, an address or a price, so the log keeps nothing about a person.
 */
import type { WorkspaceContext } from '../context.js';
import { appendAuditLog } from '../ledger/auditLog.js';

export interface OrderChange {
  /** The field as the verbs name it (quantityMilli, expectedOn, customerReference), or lineAdded, lines. */
  field: string;
  /** The place of the line on the order, when it is about one. */
  line?: number;
  /** Old and new, for a day or a quantity; left out for a text, which the log does not keep. */
  from?: string | null;
  to?: string | null;
}

const said = (v: string | null | undefined): string => v ?? 'none';

export function changeWords(c: OrderChange): string {
  const what = c.line === undefined ? c.field : `line ${c.line} ${c.field}`;
  return c.from === undefined && c.to === undefined ? what : `${what} ${said(c.from)} > ${said(c.to)}`;
}

export function recordOrderChange(ctx: WorkspaceContext, orderId: string, kind: 'dates' | 'changes', changes: readonly OrderChange[], at: string): void {
  if (changes.length === 0) return;
  appendAuditLog(
    { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
    { entityKind: 'sales_order', entityId: orderId, action: `${kind}: ${changes.map(changeWords).join(', ')}`, actor: ctx.actor, at },
  );
}

const TAKEN_BACK = 'confirmation_taken_back';

/**
 * US-D03.56: a confirmation taken back. The order row forgets it (its next one writes the same columns), so this one line
 * keeps both: who confirmed when, and, as the row's own actor and time, who took it back.
 */
export function recordConfirmationTakenBack(ctx: WorkspaceContext, orderId: string, was: { at: string | null; by: string | null }, at: string): void {
  appendAuditLog(
    { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
    { entityKind: 'sales_order', entityId: orderId, action: `${TAKEN_BACK}: ${said(was.at)} ${said(was.by)}`, actor: ctx.actor, at },
  );
}

/** When a confirmation of this order was last taken back; null when none was. */
export function lastTakenBackAt(ctx: WorkspaceContext, orderId: string): string | null {
  const row = ctx.store.db
    .prepare("SELECT at FROM audit_log WHERE workspace_id = ? AND entity_kind = 'sales_order' AND entity_id = ? AND substr(action, 1, ?) = ? ORDER BY rowid DESC LIMIT 1")
    .get(ctx.workspaceId, orderId, TAKEN_BACK.length + 2, `${TAKEN_BACK}: `) as { at: string } | undefined;
  return row?.at ?? null;
}

function readWords(words: string): OrderChange {
  const m = /^(?:line (\d+) )?(\S+)(?: (\S+) > (\S+))?$/.exec(words);
  if (m === null) return { field: words };
  const value = (v: string | undefined): string | null => (v === undefined || v === 'none' ? null : v);
  return { field: m[2] as string, ...(m[1] === undefined ? {} : { line: Number(m[1]) }), ...(m[3] === undefined ? {} : { from: value(m[3]), to: value(m[4]) }) };
}

export interface OrderTrailEvent {
  at: string;
  event: 'changed' | 'on_hold' | 'released' | 'confirmed' | 'confirmation_taken_back';
  actor: string | null;
  reason?: string | null;
  changes?: OrderChange[];
}

/** The changes, holds, releases and confirmations taken back of an order, oldest first. */
export function orderTrail(ctx: WorkspaceContext, orderId: string): OrderTrailEvent[] {
  const rows = ctx.store.db
    .prepare("SELECT action, actor, at FROM audit_log WHERE workspace_id = ? AND entity_kind = 'sales_order' AND entity_id = ? ORDER BY rowid")
    .all(ctx.workspaceId, orderId) as { action: string; actor: string | null; at: string }[];
  const out: OrderTrailEvent[] = [];
  for (const { action, actor, at } of rows) {
    const cut = action.indexOf(': ');
    const kind = action.slice(0, cut);
    const rest = action.slice(cut + 2);
    if (kind === 'dates' || kind === 'changes') out.push({ at, event: 'changed', actor, changes: rest.split(', ').map(readWords) });
    else if (kind === 'hold') out.push({ at, event: 'on_hold', actor, reason: rest });
    else if (kind === 'release') out.push({ at, event: 'released', actor, reason: rest });
    else if (kind === TAKEN_BACK) {
      const gap = rest.indexOf(' ');
      const by = rest.slice(gap + 1);
      // An order confirmed before the order kept who and when names no moment to show.
      if (rest.slice(0, gap) !== 'none') out.push({ at: rest.slice(0, gap), event: 'confirmed', actor: by === 'none' ? null : by });
      out.push({ at, event: 'confirmation_taken_back', actor });
    }
  }
  return out;
}
