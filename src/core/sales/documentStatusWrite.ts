/**
 * THE ONE WRITE OF `document.status` (K0 fix-transition-race, configuration benchmark finding F1).
 *
 * `document.status` had eight writers, and two of them (the cancel and the plain move in `transitionDocument`) wrote
 * `UPDATE document SET status = ? WHERE workspace_id = ? AND id = ?` with no prior-status predicate. The Studio and
 * `till mcp` are two processes on one SQLite file (D12), so a move judged on a row read before the write lock could
 * overwrite a move the other process committed in between: a declined quote over an accepted one, a second cancel of
 * an invoice whose revenue was already reversed.
 *
 * Every status write now goes through here. The write names the status it expects to find (`from`) and is guarded on
 * it (`... AND status = ?`); when no row changes, the document moved under the caller and the answer is the refusal
 * `status_changed`, carrying the status it found. `test/sales/document-status-writers-census.test.mjs` lists every
 * writer of `document.status` and fails on a new one that does not come through this module.
 *
 * K6 (G24 US-G24.18): this module is now the A10 family's adapter over the ONE status door
 * (`src/core/customization/process/statusDoor.ts`), which writes the guarded statement for every family, checks the
 * move against A10's transition table (or, for a move TILL derives, against the derived edges) and notes it for
 * `document.status_changed`. The API and the refusal are unchanged.
 *
 * §H-TENANT: every statement here is scoped by `ctx.workspaceId`.
 */
import type { WorkspaceContext } from '../context.js';
import { err, type Result } from '../result.js';
import { currentStatus, deleteDraftRow, tryMoveStatus } from '../customization/process/statusDoor.js';
import { customerLeavesRecord } from './customerRecordWas.js';

/** The columns a status move may set beside the status (the issue stamps its number and dates in the same write). */
export type StatusMoveColumn = 'number' | 'issue_date' | 'due_date' | 'posted_entry_id';

export interface DocumentStatusMove {
  documentId: string;
  /**
   * The status the caller judged the move on: the write lands only while the row still carries it.
   *
   * THE CONTRACT (K0 critic L3 and H1): `from` is the status read BEFORE the caller's write transaction, the one its
   * decision was made on (a plan, a guard, a preview). A status read inside the same IMMEDIATE transaction can never
   * differ from what the row holds, so a guard on it means nothing: that is how a payment planned on an issued invoice
   * overwrote a cancel another process committed in between (H1). A writer with no earlier read (a derived re-run
   * inside one transaction, `refreshSettledByCredit`) names the status it re-derives from and says so beside the call.
   */
  from: string;
  to: string;
  /** Further columns written in the same guarded statement. */
  set?: Partial<Record<StatusMoveColumn, string | number | null>>;
  /** A move TILL derives (A14's payment status, a conversion's mark): checked against the derived edges (K6). */
  derived?: boolean;
}

/**
 * Carries a `status_changed` refusal out of a write transaction, so everything written in it rolls back and nothing
 * is memoised. The verb's own abort handler unwraps `.result`.
 */
export class DocumentStatusChanged extends Error {
  constructor(public readonly result: Result) {
    super('status_changed');
    this.name = 'DocumentStatusChanged';
  }
}

/** The refusal a lost move earns: the status the caller expected, the one it found, and where it wanted to go. */
export function statusChangedRefusal(documentId: string, expected: string, current: string | null, to: string): Result {
  return err('status_changed', {
    documentId,
    expected,
    current,
    to,
    reason: 'the document moved since it was read; read it again and decide on its current status',
  });
}

/** The status the row carries now (inside the caller's transaction), or null when the row is gone. */
export function currentDocumentStatus(ctx: WorkspaceContext, documentId: string): string | null {
  return currentStatus(ctx, 'document', documentId);
}

/**
 * Move one document's status from `from` to `to` with ONE guarded statement (through the one door). Returns whether
 * the row moved; when it did not, `current` is the status the row carries now (null when the row is gone). A move
 * A10's table (or its derived edges) does not admit is a broken invariant here, because every caller judged the edge
 * first (`assertTransition`, the convert table, A14's derivation): it throws.
 */
export function tryMoveDocumentStatus(
  ctx: WorkspaceContext,
  move: DocumentStatusMove,
): { moved: true } | { moved: false; current: string | null } {
  const set: Record<string, string | number | null> = {};
  for (const [column, value] of Object.entries(move.set ?? {})) if (value !== undefined) set[column] = value;
  const r = tryMoveStatus(ctx, { family: 'document', id: move.documentId, from: move.from, to: move.to, set, derived: move.derived === true });
  if (r.moved) return { moved: true };
  if (r.why === 'edge_not_allowed') {
    throw new Error(`document ${move.documentId}: ${move.from} -> ${move.to} is not an edge of the A10 table`);
  }
  return { moved: false, current: r.current };
}

/** `tryMoveDocumentStatus`, throwing `DocumentStatusChanged` (the `status_changed` refusal) when the row moved. */
export function moveDocumentStatus(ctx: WorkspaceContext, move: DocumentStatusMove): void {
  const r = tryMoveDocumentStatus(ctx, move);
  if (!r.moved) throw new DocumentStatusChanged(statusChangedRefusal(move.documentId, move.from, r.current, move.to));
}

/**
 * Delete a DRAFT document row (the draft cancel: a draft posted nothing and is removed outright). Guarded on `draft`,
 * so a draft another process issued in between is never deleted; throws `status_changed` then.
 */
export function deleteDraftDocument(ctx: WorkspaceContext, documentId: string): void {
  customerLeavesRecord(ctx, 'document', documentId);
  if (!deleteDraftRow(ctx, 'document', documentId)) {
    throw new DocumentStatusChanged(statusChangedRefusal(documentId, 'draft', currentDocumentStatus(ctx, documentId), 'cancelled'));
  }
}
