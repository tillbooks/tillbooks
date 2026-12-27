/**
 * THE ONE STATUS DOOR (K6, G24 US-G24.18 boundary, US-G24.27).
 *
 * Every write of a LEGAL status of every document family goes through here: the A10 documents, D03's sales orders and
 * delivery notes, D02's purchase orders, the goods receipts, requisitions and supplier returns, A17's vendor bills,
 * vendor credits and supplier prepayments, E02's expense claims, B01's time entries, B00's projects and A12's
 * recurring schedules (`statusFamilies.ts`). A move:
 *  1. is checked against the family's edges (its own transition table, unchanged, or the derived edges for a move TILL
 *     derives itself); an edge the family does not admit is refused `edge_not_allowed` and nothing is written;
 *  2. is written by ONE statement guarded on the status the caller judged (`... AND status = ?`), §H-TENANT scoped, so
 *     a row another writer moved in between is never overwritten (`status_changed`, K0's guard, now for every family);
 *  3. is noted for `document.status_changed`, which G01 hears after the verb committed (`statusFrame.ts`).
 *
 * K6 CHANGES NO BEHAVIOUR: the edges are what the writers walked before K6, and each writer keeps its own guards and
 * refusals in front of the door. A move to the same status (`from === to`) is a touch: written (the writer's stamps
 * still land) and checked against nothing, and it emits no event, because nothing moved.
 *
 * `test/customization/status-door-census.test.mjs` reads `src/` and fails on a statement outside this file that writes
 * `status` on a family table, unless the reviewed allowlist names it with its reason.
 */
import type { WorkspaceContext } from '../../context.js';
import { err, type Result } from '../../result.js';
import { admitsMove, FAMILY_DEFS, type StatusFamily } from './statusFamilies.js';
import { noteStatusChange, STATUS_CHANGED_VERSION } from './statusFrame.js';

export type StatusValue = string | number | null;

export interface StatusMove {
  readonly family: StatusFamily;
  readonly id: string;
  /**
   * The status the caller judged the move on: the write lands only while the row still carries it (K0's contract:
   * read before the caller's own write transaction where it judged there, else the status its derivation starts from).
   */
  readonly from: string;
  readonly to: string;
  /** Further columns written in the same guarded statement; each must be in the family's closed column list. */
  readonly set?: Readonly<Record<string, StatusValue>>;
  /** A move TILL derives itself (a payment, a quantity, a conversion mark, a reversal's walk back). */
  readonly derived?: boolean;
}

export type StatusMoveOutcome =
  | { moved: true }
  | { moved: false; why: 'edge_not_allowed' | 'status_changed'; current: string | null };

/** Read one row's status and kind, inside the caller's transaction. */
function readRow(ctx: WorkspaceContext, family: StatusFamily, id: string): { status: string; kind: string } | undefined {
  const def = FAMILY_DEFS[family];
  const kindSql = def.kindColumn === null ? '' : `, ${def.kindColumn} AS kind`;
  const row = ctx.store.db
    .prepare(`SELECT status${kindSql} FROM ${def.table} WHERE workspace_id = ? AND id = ?`)
    .get(ctx.workspaceId, id) as { status: string; kind?: string } | undefined;
  return row === undefined ? undefined : { status: row.status, kind: row.kind ?? family };
}

/** The status a family row carries now (null when it is gone). */
export function currentStatus(ctx: WorkspaceContext, family: StatusFamily, id: string): string | null {
  return readRow(ctx, family, id)?.status ?? null;
}

/** Move one row's legal status through the family's edges and the guarded write. Writes nothing when not moved. */
export function tryMoveStatus(ctx: WorkspaceContext, move: StatusMove): StatusMoveOutcome {
  const def = FAMILY_DEFS[move.family];
  const row = readRow(ctx, move.family, move.id);
  const kind = row?.kind ?? move.family;
  if (move.from !== move.to && !admitsMove(move.family, kind, move.from, move.to, move.derived === true)) {
    // A caller whose `from` is stale judged a row that has moved on: that is K0's `status_changed`, whatever the
    // edge it asked for. Only a move judged on the row's real status is refused for its edge.
    if (row?.status !== move.from) return { moved: false, why: 'status_changed', current: row?.status ?? null };
    return { moved: false, why: 'edge_not_allowed', current: row.status };
  }
  const sets = ['status = ?'];
  const params: StatusValue[] = [move.to];
  for (const [column, value] of Object.entries(move.set ?? {})) {
    // A programming error, never a user's: the names are interpolated, so only the family's own columns pass.
    if (!def.columns.includes(column)) throw new Error(`status door: ${move.family} may not set ${column} with a move`);
    sets.push(`${column} = ?`);
    params.push(value);
  }
  const changed = ctx.store.db
    .prepare(`UPDATE ${def.table} SET ${sets.join(', ')} WHERE workspace_id = ? AND id = ? AND status = ?`)
    .run(...params, ctx.workspaceId, move.id, move.from).changes;
  if (changed !== 1) return { moved: false, why: 'status_changed', current: currentStatus(ctx, move.family, move.id) };
  if (move.from !== move.to) {
    noteStatusChange({
      version: STATUS_CHANGED_VERSION,
      family: move.family,
      kind,
      documentId: move.id,
      from: move.from,
      to: move.to,
      workFrom: null,
      workTo: null,
      at: ctx.clock.now(),
    });
  }
  return { moved: true };
}

/** The refusal a move the door did not write earns, for a writer that answers it. */
export function statusMoveRefusal(move: StatusMove, outcome: Exclude<StatusMoveOutcome, { moved: true }>): Result {
  return err(outcome.why, {
    family: move.family,
    id: move.id,
    expected: move.from,
    current: outcome.current,
    to: move.to,
    reason:
      outcome.why === 'status_changed'
        ? 'the document moved since it was read; read it again and decide on its current status'
        : 'the document family does not admit this move',
  });
}

/** Thrown by `moveStatus` when the door wrote nothing; carries the refusal so a writer's abort handler can answer it. */
export class StatusMoveRefused extends Error {
  constructor(public readonly result: Result, public readonly outcome: Exclude<StatusMoveOutcome, { moved: true }>) {
    super(`status door: ${outcome.why}`);
    this.name = 'StatusMoveRefused';
  }
}

/**
 * `tryMoveStatus` for a writer that judged the move inside its own write transaction, where a miss is a broken
 * invariant (or another process moved the row): it throws, and the transaction rolls back.
 */
export function moveStatus(ctx: WorkspaceContext, move: StatusMove): void {
  const r = tryMoveStatus(ctx, move);
  if (!r.moved) throw new StatusMoveRefused(statusMoveRefusal(move, r), r);
}

/**
 * Delete a draft row (A10's draft cancel: a draft posted nothing and is removed outright). Guarded on `draft`, so a
 * draft another process issued in between is never deleted. Noted as `draft -> cancelled`.
 */
export function deleteDraftRow(ctx: WorkspaceContext, family: StatusFamily, id: string): boolean {
  const def = FAMILY_DEFS[family];
  const kind = readRow(ctx, family, id)?.kind ?? family;
  const changed = ctx.store.db
    .prepare(`DELETE FROM ${def.table} WHERE workspace_id = ? AND id = ? AND status = 'draft'`)
    .run(ctx.workspaceId, id).changes;
  if (changed !== 1) return false;
  noteStatusChange({
    version: STATUS_CHANGED_VERSION,
    family,
    kind,
    documentId: id,
    from: 'draft',
    to: 'cancelled',
    workFrom: null,
    workTo: null,
    at: ctx.clock.now(),
  });
  return true;
}
