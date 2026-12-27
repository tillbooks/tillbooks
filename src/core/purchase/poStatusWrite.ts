/**
 * THE ONE WRITE OF `purchase_order.status` (K0 fix-po-edges, configuration benchmark finding D3).
 *
 * The status had seven writers in five files, and four of them (the 3-way match's close and its undo, `po_reopen`,
 * the amendment's status sync) wrote past D02's transition table, two on edges the table did not list. Every writer
 * now comes through here: the move is checked against `isPoTransitionAllowed`, the one §H-ENUM authority, and written
 * with `... AND status = ?` on the status the caller judged, so a move the table does not admit, or a row another
 * writer moved, is never written. `test/purchase/po-status-edges.test.mjs` fails on a new writer outside this module.
 * Since K6 the check and the write are the one status door's (`customization/process/statusDoor.ts`).
 *
 * §H-TENANT: the statement is scoped by `ctx.workspaceId`. `updated_at` is stamped with the move.
 */
import type { WorkspaceContext } from '../context.js';
import type { PoStatus } from './poEnums.js';
import { tryMoveStatus } from '../customization/process/statusDoor.js';
import { directDeliveryChanged } from '../stock/lotAsks.js';

/** The columns a status move may set in the same statement (a closed list: the names are interpolated). */
export type PoMoveColumn = 'sent_artifact_ref' | 'sent_at' | 'cancel_reason';
const MOVE_COLUMNS: readonly PoMoveColumn[] = ['sent_artifact_ref', 'sent_at', 'cancel_reason'];

export interface PoStatusMove {
  poId: string;
  /** The status the caller judged the move on. */
  from: PoStatus;
  to: PoStatus;
  set?: Partial<Record<PoMoveColumn, string | null>>;
}

/** Why a move was not written: the table does not admit the edge, or the row no longer carries `from`. */
export type PoMoveOutcome = { moved: true } | { moved: false; why: 'edge_not_allowed' | 'status_changed' };

/**
 * Move one order's status, through the table and the guarded write. Writes nothing when it answers `moved: false`.
 * K6 (G24 US-G24.18): the move goes through the ONE status door (`customization/process/statusDoor.ts`), which checks
 * `isPoTransitionAllowed` (the purchase-order family's edges), writes the guarded statement with `updated_at`, and notes
 * the move for `document.status_changed`. Same answers as before.
 */
export function tryMovePoStatus(ctx: WorkspaceContext, move: PoStatusMove): PoMoveOutcome {
  const set: Record<string, string | null> = { updated_at: ctx.clock.now() };
  for (const column of MOVE_COLUMNS) {
    const value = move.set?.[column];
    if (value !== undefined) set[column] = value;
  }
  const r = tryMoveStatus(ctx, { family: 'purchase_order', id: move.poId, from: move.from, to: move.to, set });
  if (!r.moved) return { moved: false, why: r.why };
  // US-J01.22: a direct delivery that is on its way, or no longer is, changes what the sales lines behind it need.
  directDeliveryChanged(ctx, move.poId);
  return { moved: true };
}

/**
 * `tryMovePoStatus` for a caller that already judged the move against the table and the row inside its own write
 * transaction: a miss there is a broken invariant, so it throws and the transaction rolls back.
 */
export function movePoStatus(ctx: WorkspaceContext, move: PoStatusMove): void {
  const r = tryMovePoStatus(ctx, move);
  if (!r.moved) throw new Error(`purchase_order ${move.poId}: ${move.from} -> ${move.to} not written (${r.why})`);
}
