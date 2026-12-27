/**
 * D239 (area 09, pj-use-draft-cancel, pj-use-duplicate): THE DRAFT LINE SEAM. A10 deletes a draft's lines in two
 * places: a cancelled draft is deleted outright, and `updateDocument` rewrites every line (a line sent with its id
 * keeps it, D315, any other gets a new one). Other
 * capabilities hang state on a draft line (B02 links billed hours to it through `time_entry.invoice_line_id`), and
 * that state must follow the line or be given back IN THE SAME TRANSACTION, never stranded on a line that is gone.
 *
 * A10 cannot import B02 (B02 imports A10), so the dependency points the other way: a capability registers a hook
 * here at load and A10 calls the registry. A hook has four optional parts:
 *  - `guard(ctx, documentId, change)`: a pure READ before any write; a non-null Result refuses the change (the
 *    caller returns it before its transaction, the TX-atomic rule).
 *  - `capture(ctx, documentId)`: read, inside the transaction, what the lines carry before they are deleted.
 *  - `afterRewrite(ctx, documentId, captured)`: after the new lines are written, keep or give back. Which stored line
 *    each new one is was decided before, once, for every capability (`draftLineMatch.ts`): state follows the id only.
 *  - `carries(ctx, lineId)`: a pure read: does this line hold state of the capability?
 *  - `beforeDelete(ctx, documentId)`: a draft is being deleted; give back what its lines carry.
 *  - `onDuplicate(ctx, sourceId)`: warnings a copy of the document carries (never a write).
 *  - `onIssued(ctx, documentId)`: a credit note was issued, in its issue transaction (B02 gives the credited
 *    hours back under `billing.credit_note_time = always`).
 *  - `onInvoiceIssued(ctx, documentId)`: an invoice was issued, in its issue transaction: warnings its answer carries.
 *  - `snapshot(ctx, documentId)`: what the lines carry, as plain JSON, for the draft's history (one entry per linked
 *    line and source row). Written into `document_revision.state_json` beside the lines of that state.
 *  - `follow(ctx, documentId, since)`: the lines of a draft were written by an edit, or it was just made: the capability
 *    may write lines of its own, in this transaction, and is not asked again about those. Answers warnings.
 *  - `restore(ctx, documentId, links)`: an earlier state was brought back (undo, «Zurück auf diesen Stand»). Called
 *    INSIDE the transaction, after the lines and parts of that state stand with their own ids. It makes this hook's
 *    links equal to `links`: a link not named is given back, a named one that is missing is linked again when its
 *    source is still open. A source billed elsewhere since answers a refusal (`already_billed`, naming it); the caller
 *    must then abort its whole transaction, so nothing is written.
 * Every hook scopes to `ctx.workspaceId` (§H-TENANT). Registration is idempotent by name.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';

export type DraftLineChange = 'rewrite' | 'cancel';

/** One link of a draft line to its source, as the history keeps it. `data` is the owning hook's own plain JSON. */
export interface DraftSourceLink {
  /** `DraftLineHook.name` of the hook that owns the link. */
  hook: string;
  lineId: string;
  data: Record<string, unknown>;
}

/** The source a line bills, as a read answers it. `openMilli` is what this line may still take, itself included. */
export interface DraftLineSource {
  lineId: string;
  kind: string;
  id: string;
  number: string | null;
  openMilli: number | null;
}

export interface DraftLineHook {
  name: string;
  snapshot?: (ctx: WorkspaceContext, documentId: string) => { lineId: string; data: Record<string, unknown> }[];
  /** What the lines bill, for `lines[n].source` of a read (`lineSources.ts`). */
  sources?: (ctx: WorkspaceContext, documentId: string) => DraftLineSource[];
  restore?: (ctx: WorkspaceContext, documentId: string, links: readonly { lineId: string; data: Record<string, unknown> }[]) => Result | null;
  guard?: (ctx: WorkspaceContext, documentId: string, change: DraftLineChange) => Result | null;
  capture?: (ctx: WorkspaceContext, documentId: string) => unknown;
  afterRewrite?: (ctx: WorkspaceContext, documentId: string, captured: unknown) => unknown[];
  carries?: (ctx: WorkspaceContext, lineId: string) => boolean;
  beforeDelete?: (ctx: WorkspaceContext, documentId: string) => unknown[];
  onDuplicate?: (ctx: WorkspaceContext, sourceId: string) => unknown[];
  onIssued?: (ctx: WorkspaceContext, documentId: string) => void;
  /** Why this invoice must not leave the draft, asked under the write lock (US-B02.36: goods came back since). */
  beforeIssue?: (ctx: WorkspaceContext, documentId: string) => Result | null;
  /** Why an issued document must not be cancelled: a pure read, asked before the act and again under the write lock. */
  beforeCancel?: (ctx: WorkspaceContext, documentId: string) => Result | null;
  /** An issued document was cancelled: what its lines billed, or what it gave back, follows in the same transaction. */
  onCancelled?: (ctx: WorkspaceContext, documentId: string) => void;
  onInvoiceIssued?: (ctx: WorkspaceContext, documentId: string) => unknown[];
  follow?: (ctx: WorkspaceContext, documentId: string, since: DraftWritten) => unknown[];
}

/** What was written of a draft: `born` with it, or by an edit: which of its lines are new, and of which it says itself what becomes of them (`decided`, absent where whole lines were sent: they say it of none). */
export type DraftWritten = { born: true } | { born: false; isNew: (lineId: string) => boolean; decided?: (lineId: string) => boolean };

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

/** The first refusal any hook gives the issue of this invoice, else null. */
export function guardDraftIssue(ctx: WorkspaceContext, documentId: string): Result | null {
  for (const hook of HOOKS.values()) {
    const refusal = hook.beforeIssue?.(ctx, documentId) ?? null;
    if (refusal !== null) return refusal;
  }
  return null;
}

/** The first refusal any hook gives the cancel of this issued document, else null. */
export function guardIssuedCancel(ctx: WorkspaceContext, documentId: string): Result | null {
  for (const hook of HOOKS.values()) {
    const refusal = hook.beforeCancel?.(ctx, documentId) ?? null;
    if (refusal !== null) return refusal;
  }
  return null;
}

/** An issued document was cancelled: each hook follows inside that transaction. */
export function documentCancelledHooks(ctx: WorkspaceContext, documentId: string): void {
  for (const hook of HOOKS.values()) hook.onCancelled?.(ctx, documentId);
}

/** A document was issued (a credit note, today): each hook reacts inside the issue transaction. */
export function documentIssuedHooks(ctx: WorkspaceContext, documentId: string): void {
  for (const hook of HOOKS.values()) hook.onIssued?.(ctx, documentId);
}

/** An invoice was issued: what the hooks have to say about it, inside the issue transaction. */
export function invoiceIssuedWarnings(ctx: WorkspaceContext, documentId: string): unknown[] {
  return [...HOOKS.values()].flatMap((hook) => hook.onInvoiceIssued?.(ctx, documentId) ?? []);
}

/** The lines of a draft were written, or it was just made: each hook lets its own lines follow. Returns their warnings. */
export function draftFollows(ctx: WorkspaceContext, documentId: string, since: DraftWritten): unknown[] {
  return [...HOOKS.values()].flatMap((hook) => hook.follow?.(ctx, documentId, since) ?? []);
}

/** What the hooks say the lines bill. */
export function draftLineSources(ctx: WorkspaceContext, documentId: string): DraftLineSource[] {
  return [...HOOKS.values()].flatMap((hook) => hook.sources?.(ctx, documentId) ?? []);
}

/** Every link the draft's lines carry now, for the state a revision stores. */
export function snapshotDraftLinks(ctx: WorkspaceContext, documentId: string): DraftSourceLink[] {
  const out: DraftSourceLink[] = [];
  for (const hook of HOOKS.values()) {
    for (const l of hook.snapshot?.(ctx, documentId) ?? []) out.push({ hook: hook.name, lineId: l.lineId, data: l.data });
  }
  return out;
}

/**
 * Bring the links of a restored state back (every hook, also one the state names no link for: it gives its present
 * links back). The first refusal is answered and the caller aborts its transaction. Links of a hook this build does
 * not know refuse `source_unknown`, so a state is never brought back without its links.
 */
export function restoreDraftLinks(ctx: WorkspaceContext, documentId: string, links: readonly DraftSourceLink[]): Result | null {
  const unknown = links.find((l) => HOOKS.get(l.hook)?.restore === undefined);
  if (unknown !== undefined) return err('source_unknown', { documentId, hook: unknown.hook, lineId: unknown.lineId });
  for (const hook of HOOKS.values()) {
    if (hook.restore === undefined) continue;
    const refused = hook.restore(ctx, documentId, links.filter((l) => l.hook === hook.name).map((l) => ({ lineId: l.lineId, data: l.data })));
    if (refused !== null) return refused;
  }
  return null;
}

/** Whether any capability hangs state on this draft line (billed hours, rebilled expenses). A pure read. */
export function draftLineCarries(ctx: WorkspaceContext, lineId: string): boolean {
  return [...HOOKS.values()].some((hook) => hook.carries?.(ctx, lineId) === true);
}
