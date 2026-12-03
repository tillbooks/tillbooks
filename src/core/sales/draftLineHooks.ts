/**
 * D239 (area 09, pj-use-draft-cancel, pj-use-duplicate): THE DRAFT LINE SEAM. A10 deletes a draft's lines in two
 * places: a cancelled draft is deleted outright, and `updateDocument` rewrites every line with new ids. Other
 * capabilities hang state on a draft line (B02 links billed hours to it through `time_entry.invoice_line_id`), and
 * that state must follow the line or be given back IN THE SAME TRANSACTION, never stranded on a line that is gone.
 *
 * A10 cannot import B02 (B02 imports A10), so the dependency points the other way: a capability registers a hook
 * here at load and A10 calls the registry. A hook has four optional parts:
 *  - `guard(ctx, documentId, change)`: a pure READ before any write; a non-null Result refuses the change (the
 *    caller returns it before its transaction, the TX-atomic rule).
 *  - `capture(ctx, documentId)`: read, inside the transaction, what the lines carry before they are deleted.
 *  - `afterRewrite(ctx, documentId, captured)`: after the new lines are written, re-point or give back.
 *  - `beforeDelete(ctx, documentId)`: a draft is being deleted; give back what its lines carry.
 *  - `onDuplicate(ctx, sourceId)`: warnings a copy of the document carries (never a write).
 *  - `onIssued(ctx, documentId)`: a credit note was issued, in its issue transaction (B02 gives the credited
 *    hours back under `billing.credit_note_time = always`).
 * Every hook scopes to `ctx.workspaceId` (§H-TENANT). Registration is idempotent by name.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';

export type DraftLineChange = 'rewrite' | 'cancel';

export interface DraftLineHook {
  name: string;
  guard?: (ctx: WorkspaceContext, documentId: string, change: DraftLineChange) => Result | null;
  capture?: (ctx: WorkspaceContext, documentId: string) => unknown;
  afterRewrite?: (ctx: WorkspaceContext, documentId: string, captured: unknown) => unknown[];
  beforeDelete?: (ctx: WorkspaceContext, documentId: string) => unknown[];
  onDuplicate?: (ctx: WorkspaceContext, sourceId: string) => unknown[];
  onIssued?: (ctx: WorkspaceContext, documentId: string) => void;
}

const HOOKS = new Map<string, DraftLineHook>();

export function registerDraftLineHook(hook: DraftLineHook): void {
  HOOKS.set(hook.name, hook);
}

/** The first refusal any hook gives a change of this draft's lines, else null. */
export function guardDraftLineChange(ctx: WorkspaceContext, documentId: string, change: DraftLineChange): Result | null {
  for (const hook of HOOKS.values()) {
    const refusal = hook.guard?.(ctx, documentId, change) ?? null;
    if (refusal !== null) return refusal;
  }
  return null;
}

/** What every hook needs from the lines before a rewrite deletes them. */
export function captureDraftLines(ctx: WorkspaceContext, documentId: string): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const hook of HOOKS.values()) if (hook.capture !== undefined) out.set(hook.name, hook.capture(ctx, documentId));
  return out;
}

/** After the new lines exist: each hook re-points or gives back. Returns the warnings the hooks raise. */
export function afterDraftLinesRewritten(ctx: WorkspaceContext, documentId: string, captured: Map<string, unknown>): unknown[] {
  const warnings: unknown[] = [];
  for (const hook of HOOKS.values()) {
    if (hook.afterRewrite !== undefined) warnings.push(...hook.afterRewrite(ctx, documentId, captured.get(hook.name)));
  }
  return warnings;
}

/** A draft is about to be deleted: each hook gives back what its lines carry. */
export function beforeDraftDeleted(ctx: WorkspaceContext, documentId: string): unknown[] {
  const warnings: unknown[] = [];
  for (const hook of HOOKS.values()) if (hook.beforeDelete !== undefined) warnings.push(...hook.beforeDelete(ctx, documentId));
  return warnings;
}

/** The warnings a copy of this document carries. */
export function duplicateWarnings(ctx: WorkspaceContext, sourceId: string): unknown[] {
  const warnings: unknown[] = [];
  for (const hook of HOOKS.values()) if (hook.onDuplicate !== undefined) warnings.push(...hook.onDuplicate(ctx, sourceId));
  return warnings;
}

/** A document was issued (a credit note, today): each hook reacts inside the issue transaction. */
export function documentIssuedHooks(ctx: WorkspaceContext, documentId: string): void {
  for (const hook of HOOKS.values()) hook.onIssued?.(ctx, documentId);
}
