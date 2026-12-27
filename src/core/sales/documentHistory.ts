/**
 * D315 (A10 US-A10.27): READ THE HISTORY OF A DRAFT, TAKE A STEP BACK, GO BACK TO A STATE. `documentRevisions.ts`
 * records; nothing here deletes a revision: an undo and a restore are changes themselves and write their own.
 *
 * UNDO is a stack, as every editor has it. Only the step on top can be taken back, else `newer_changes`: a change
 * someone else made since is never overwritten by an old state. Taking back an undo redoes it; undoing twice goes back
 * two steps; a new change ends what could be redone.
 *
 * A STATE IS WRITTEN BACK THROUGH THE ONE LINE WRITER (`updateDocument`), with the ids, prices and stamps it stored:
 * the lines are engine copies of stored lines, never priced again. What a line was linked to comes back through the
 * hook that owns the link (`restoreDraftLinks`); a source billed elsewhere since refuses `already_billed`, and a link
 * whose owner cannot bring it back `source_not_restorable`. A refusal writes nothing.
 */
import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { getDocument, survivorOf, updateDocument, type DocumentLineInput, type UpdateDocumentPatch } from './document.js';
import { deleteDocumentParts, insertDocumentPart } from './documentParts.js';
import { restoreDraftLinks } from './draftLineHooks.js';
import { copiedLine, stampOfColumns, type StoredLine } from './lineDecision.js';
import { billedBeyondOrder } from './orderInvoiceLink.js';
import { originOf, payloadOf, PRICE_ACT, type OriginRow } from './linePrice.js';
import { AGREED, storedAgreed, type AgreedColumns } from './agreedPrice.js';
import { restoreLineMarks } from './writtenAccount.js';
import { TRACE, keepTrace } from './priceTrace.js';
import { DISCOUNT, discountOf, storedDiscount, type DiscountColumns } from './lineDiscount.js';
import type { LineDiscount } from './lineAmount.js';
import {
  STATE_FIELDS,
  UNRESTORABLE,
  readDraftState,
  readRevisions,
  sameState,
  statesOf,
  withRevision,
  type DraftState,
  type RevisionAct,
  type RevisionChange,
  type RevisionRow,
  type StateLine,
} from './documentRevisions.js';

/** Carries a refusal out of a transaction so it rolls back whole. */
export class DraftAbort {
  constructor(public readonly result: Result) {}
}

/** The draft a call edits, or the refusal: unknown and foreign ids answer alike, an issued document is immutable. */
export function draftRefusal(ctx: WorkspaceContext, documentId: unknown): Result | null {
  if (typeof documentId !== 'string' || documentId.length === 0) return err('invalid_input', { field: 'documentId' });
  const row = ctx.store.db.prepare('SELECT status FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as { status: string } | undefined;
  if (row === undefined) return err('not_found', { documentId });
  if (row.status !== 'draft') return err('document_immutable', { documentId, status: row.status });
  return null;
}

/**
 * Run a write on one draft: the key belongs to this document, a refusal rolls back and is never remembered. Without a key
 * it is one transaction all the same, only a repeated call applies again (`document_edit`; an undo names its revision).
 */
export function onDraft(ctx: WorkspaceContext, verb: string, input: { documentId: string; idempotencyKey?: unknown }, write: () => Result): Result {
  const { idempotencyKey } = input;
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0)) return err('invalid_input', { field: 'idempotencyKey' });
  const run = (): Result => {
    const refused = draftRefusal(ctx, input.documentId);
    if (refused !== null) throw new DraftAbort(refused);
    const result = write();
    if (!result.ok) throw new DraftAbort(result);
    return result;
  };
  try {
    return idempotencyKey === undefined ? ctx.store.tx(run) : ctx.store.rememberIdempotent(ctx.workspaceId, JSON.stringify([input.documentId, idempotencyKey]), verb, run);
  } catch (e) {
    if (e instanceof DraftAbort) return e.result;
    throw e;
  }
}

/**
 * The revisions that only say the customer was merged into another one: a merge is not a change of this draft and cannot
 * be taken back from it, so an undo steps over it. The state before it is written back under the surviving customer.
 */
function mergesIn(ctx: WorkspaceContext, rows: readonly RevisionRow[]): Set<string> {
  const out = new Set<string>();
  for (const r of rows) {
    if (r.act !== 'outside') continue;
    const changes = JSON.parse(r.changes_json) as RevisionChange[];
    const c = changes.length === 1 ? changes[0] : undefined;
    if (c?.what === 'field' && c.field === 'contactId' && typeof c.before === 'string' && typeof c.after === 'string' && survivorOf(ctx, c.before) === survivorOf(ctx, c.after)) out.add(r.id);
  }
  return out;
}

/** The state under the customer a merged one lives on as. */
function underSurvivor(ctx: WorkspaceContext, state: DraftState): DraftState {
  const contactId = state.document.contactId;
  return contactId === null ? state : { ...state, document: { ...state.document, contactId: survivorOf(ctx, contactId) } };
}

/** Whether the draft moved past its last revision by more than a merge of its customer. */
function movedSince(ctx: WorkspaceContext, rows: readonly RevisionRow[], now: DraftState): boolean {
  const states = statesOf(rows);
  const last = states[states.length - 1] ?? null;
  return last !== null && !sameState(underSurvivor(ctx, last), underSurvivor(ctx, now));
}

/** The steps that can be taken back and redone, by revision id, the next one last; the others an undo took back. */
function steps(rows: readonly RevisionRow[], merges: ReadonlySet<string>): { undo: string[]; redo: string[]; undone: Set<string> } {
  const undo: string[] = [];
  const redo: string[] = [];
  const undone = new Set<string>();
  for (const row of rows) {
    if (row.act === 'create' || row.act === 'issue' || merges.has(row.id)) continue;
    if (row.undoes_id === null) {
      undo.push(row.id);
      redo.length = 0;
      continue;
    }
    // Follow what it took back down to the step itself: taken back an odd number of times, the step is off.
    let base = rows.find((r) => r.id === row.undoes_id);
    let off = true;
    while (base !== undefined && base.undoes_id !== null) {
      const next = base.undoes_id;
      base = rows.find((r) => r.id === next);
      off = !off;
    }
    undone.add(row.undoes_id);
    if (base === undefined) continue;
    if (off) {
      undo.pop();
      undone.add(base.id);
      redo.push(row.id);
    } else {
      redo.pop();
      undone.delete(base.id);
      undo.push(base.id);
    }
  }
  return { undo, redo, undone };
}

export interface HistoryEntry {
  revisionId: string | null;
  act: RevisionAct;
  changes: RevisionChange[];
  undoesId: string | null;
  /** An undo took this step back. */
  undone: boolean;
  /** Why no undo takes this step back: the customer was merged into another one. An undo steps over it. */
  stays?: 'contact_merged';
  actor: string | null;
  at: string;
}

/** `document_history`: what happened to a document while it was a draft, newest first. */
export function documentHistory(ctx: WorkspaceContext, input: { documentId: string; limit?: number }): Result {
  if (typeof input.documentId !== 'string' || input.documentId.length === 0) return err('invalid_input', { field: 'documentId' });
  if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1)) return err('invalid_input', { field: 'limit' });
  const doc = ctx.store.db.prepare('SELECT status, created_at FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.documentId) as
    | { status: string; created_at: string }
    | undefined;
  if (doc === undefined) return err('not_found', { documentId: input.documentId });
  const rows = readRevisions(ctx, input.documentId);
  const merges = mergesIn(ctx, rows);
  const { undo, redo, undone } = steps(rows, merges);
  const entries: HistoryEntry[] = rows.map((r) => ({
    revisionId: r.id,
    act: r.act,
    changes: JSON.parse(r.changes_json) as RevisionChange[],
    undoesId: r.undoes_id,
    undone: undone.has(r.id),
    ...(merges.has(r.id) ? { stays: 'contact_merged' as const } : {}),
    actor: r.actor,
    at: r.at,
  }));
  if (entries.length === 0) {
    // Nothing was changed since the document was made: its own beginning is the whole history.
    const born = ctx.store.db
      .prepare('SELECT actor, at FROM document_status_history WHERE workspace_id = ? AND document_id = ? ORDER BY at, rowid LIMIT 1')
      .get(ctx.workspaceId, input.documentId) as { actor: string | null; at: string } | undefined;
    entries.push({ revisionId: null, act: 'create', changes: [], undoesId: null, undone: false, actor: born?.actor ?? null, at: born?.at ?? doc.created_at });
  }
  entries.reverse();
  const state = doc.status === 'draft' ? readDraftState(ctx, input.documentId) : null;
  const open = state !== null && !movedSince(ctx, rows, state);
  return ok({
    documentId: input.documentId,
    status: doc.status,
    revisions: input.limit === undefined ? entries : entries.slice(0, input.limit),
    total: entries.length,
    // What ⌘Z and ⇧⌘Z take back next; null when there is nothing, or the document is no draft any more.
    undoable: open ? (undo[undo.length - 1] ?? null) : null,
    redoable: open ? (redo[redo.length - 1] ?? null) : null,
  });
}

/** `document_undo`: take back exactly that step while it is the one on top. */
export function documentUndo(ctx: WorkspaceContext, input: { documentId: string; revisionId: string; idempotencyKey?: string }): Result {
  return onDraft(ctx, 'document_undo', input, () => {
    if (typeof input.revisionId !== 'string' || input.revisionId.length === 0) return err('invalid_input', { field: 'revisionId' });
    const rows = readRevisions(ctx, input.documentId);
    const index = rows.findIndex((r) => r.id === input.revisionId);
    const row = rows[index];
    if (row === undefined) return err('revision_not_found', { documentId: input.documentId, revisionId: input.revisionId });
    if (row.act === 'create') return err('nothing_to_undo', { documentId: input.documentId, revisionId: row.id });
    const merges = mergesIn(ctx, rows);
    if (merges.has(row.id)) return err('nothing_to_undo', { documentId: input.documentId, revisionId: row.id, reason: 'contact_merged' });
    const { undo, redo } = steps(rows, merges);
    const top = index === rows.length - 1 || undo[undo.length - 1] === row.id || redo[redo.length - 1] === row.id;
    const now = readDraftState(ctx, input.documentId) as DraftState;
    if (!top || movedSince(ctx, rows, now)) {
      const last = rows[rows.length - 1] as RevisionRow;
      return err('newer_changes', { documentId: input.documentId, revisionId: row.id, newestId: last.id, actor: last.actor, at: last.at });
    }
    // The state before a step is the one the revision before it stored.
    const target = statesOf(rows)[index - 1] ?? null;
    if (target === null) return err('revision_not_found', { documentId: input.documentId, revisionId: row.id });
    return writeState(ctx, input.documentId, target, 'undo', row.id);
  });
}

/** `document_restore`: «Zurück auf diesen Stand», the state that revision left behind. */
export function documentRestore(ctx: WorkspaceContext, input: { documentId: string; revisionId: string; idempotencyKey?: string }): Result {
  return onDraft(ctx, 'document_restore', input, () => {
    if (typeof input.revisionId !== 'string' || input.revisionId.length === 0) return err('invalid_input', { field: 'revisionId' });
    const rows = readRevisions(ctx, input.documentId);
    const target = statesOf(rows)[rows.findIndex((r) => r.id === input.revisionId)] ?? null;
    if (target === null) return err('revision_not_found', { documentId: input.documentId, revisionId: input.revisionId });
    return writeState(ctx, input.documentId, target, 'restore');
  });
}

/** Write a stored state back as one revision, and answer the document as an edit does. */
function writeState(ctx: WorkspaceContext, documentId: string, target: DraftState, act: 'undo' | 'restore', undoesId?: string): Result {
  let revisionId: string | null = null;
  let warnings: unknown[] = [];
  const written = withRevision(
    ctx,
    documentId,
    act,
    () => {
      const applied = applyState(ctx, documentId, target);
      if (applied.ok) warnings = [...((applied as { warnings?: unknown[] }).warnings ?? []), ...restoreWarnings(ctx, documentId, target)];
      return applied;
    },
    { ...(undoesId !== undefined ? { undoesId } : {}), onRecorded: (id) => (revisionId = id) },
  );
  if (!written.ok) return written;
  return draftAnswer(ctx, documentId, { revisionId, ...(warnings.length > 0 ? { warnings } : {}) });
}

/** What a state could not bring back as it was: its customer (merged since), and what an order no longer has left. */
function restoreWarnings(ctx: WorkspaceContext, documentId: string, target: DraftState): unknown[] {
  const was = target.document.contactId;
  const contactId = was === null ? null : survivorOf(ctx, was);
  const beyond = billedBeyondOrder(ctx, documentId);
  return [
    ...(contactId !== was ? [{ code: 'contact_merged', mergedId: was, contactId }] : []),
    ...(beyond.length > 0 ? [{ code: 'exceeds_order', lines: beyond, count: beyond.length }] : []),
  ];
}

/** The answer of every edit: the document as `get_document` reads it, with the revision the act wrote. */
export function draftAnswer(ctx: WorkspaceContext, documentId: string, extra: Record<string, unknown>): Result {
  const view = getDocument(ctx, { documentId });
  return view.ok ? ok({ ...(view as unknown as Record<string, unknown>), ...extra }) : view;
}

function restoredLine(ctx: WorkspaceContext, l: StateLine): { ok: true; line: DocumentLineInput } | { ok: false; result: Result } {
  const row = l as unknown as Parameters<typeof payloadOf>[0];
  const base = {
    ...payloadOf(row),
    priceOrigin: originOf(l as unknown as OriginRow),
    costPriceMinor: l.cost_price_minor ?? null,
    costSource: l.cost_source ?? null,
    // The stored price is the price of this state, never a reason to ask the price list again.
    [PRICE_ACT]: 'typed',
    [AGREED]: storedAgreed(l as AgreedColumns),
    // D04.2: the state that comes back had its own customer, and its lines their own trace.
    [TRACE]: keepTrace(l.price_trace_id as string | null | undefined),
    // D04.3a: and their own discount, to the Rappen.
    [DISCOUNT]: l.at_order_terms === 1 ? { ...(discountOf(l as DiscountColumns) as LineDiscount), atOrderTerms: true } : storedDiscount(l as unknown as Parameters<typeof storedDiscount>[0]),
  };
  if (typeof l.item_id !== 'string') return { ok: true, line: base as unknown as DocumentLineInput };
  const source: StoredLine = {
    id: l.id,
    itemId: l.item_id,
    stamp: stampOfColumns(l.unit as string | null, l.unit_num as number | null, l.unit_den as number | null),
    priceMinor: l.unit_price_minor as number,
    quantityMilli: l.quantity_milli as number,
  };
  const copied = copiedLine(ctx, base as Record<PropertyKey, unknown>, source);
  return copied.ok ? { ok: true, line: copied.line as unknown as DocumentLineInput } : copied;
}

/** Make the draft equal to a stored state: fields, lines, parts, then links. */
function applyState(ctx: WorkspaceContext, documentId: string, target: DraftState): Result {
  const now = readDraftState(ctx, documentId) as DraftState;
  // D04.2: a trace is no difference of a draft, but a restore brings back the one a change of customer took away.
  // V7: nor is the account a line was written with, and it comes back with its state all the same.
  const traces = (s: DraftState): string => JSON.stringify(s.lines.map((l) => [l.id, l.price_trace_id ?? null, l.written_account_id ?? null]));
  if (sameState(now, target) && traces(now) === traces(target)) return ok({});
  // A link whose owner cannot bring it back stays only where it still stands.
  const lost = target.links.find((l) => l.hook.startsWith(UNRESTORABLE) && !now.links.some((n) => n.hook === l.hook && n.lineId === l.lineId));
  if (lost !== undefined) {
    return err('source_not_restorable', { documentId, lineId: lost.lineId, source: lost.hook.slice(UNRESTORABLE.length), reason: 'the line was billed from a source that was given back; pull the source in again' });
  }
  const patch: Record<string, unknown> = {};
  for (const [field] of STATE_FIELDS) {
    let value = target.document[field] ?? null;
    // A customer merged since then lives on under another id.
    if (field === 'contactId' && value !== null) value = survivorOf(ctx, value);
    if (value !== (now.document[field] ?? null)) patch[field] = value;
  }
  // A state's prices were right for its customer, currency and date: they are written with it, never asked again.
  const scope = patch.contactId !== undefined || patch.currency !== undefined || patch.supplyDate !== undefined;
  const linesDiffer = JSON.stringify(now.lines) !== JSON.stringify(target.lines);
  if (linesDiffer || (scope && target.lines.length > 0)) {
    const lines: DocumentLineInput[] = [];
    for (const l of target.lines) {
      const line = restoredLine(ctx, l);
      if (!line.ok) return line.result;
      lines.push(line.line);
    }
    patch.lines = lines;
  }
  const updated = updateDocument(
    ctx,
    { documentId, patch: patch as UpdateDocumentPatch },
    { copied: target.lines.map(() => true), assignedIds: target.lines.map((l) => l.id), ownParts: true, restores: true },
  );
  if (!updated.ok) return updated;
  if (patch.lines !== undefined) {
    for (const l of target.lines) restoreLineMarks(ctx, documentId, l);
  }
  deleteDocumentParts(ctx, documentId);
  for (const part of target.parts) insertDocumentPart(ctx, documentId, part);
  const refused = restoreDraftLinks(ctx, documentId, target.links.filter((l) => !l.hook.startsWith(UNRESTORABLE)));
  return refused ?? updated;
}
