/**
 * The one store door of `document_part` (see `documentPartSchema.ts`): reads in document order, inserts, removes.
 * No money, no posting. Every statement carries `workspace_id` (§H-TENANT). Callers hold the transaction.
 */
import type { WorkspaceContext } from '../context.js';

export type PartKind = 'group' | 'text' | 'subtotal' | 'page_break';
export type PartPlace = 'head' | 'lines' | 'foot';
/** What can become invoice lines (verkauf-frame §11). */
export type BillingSourceKind = 'order' | 'delivery_note' | 'quote' | 'time' | 'expense' | 'series_period';

export interface DocumentPart {
  id: string;
  kind: PartKind;
  place: PartPlace;
  /** Inside the table: the line this part stands below; null before the first line. */
  afterLineId: string | null;
  seq: number;
  bound: boolean;
  body: string | null;
  /** A group's or a source head's name; a prepared text's name («Garantie»). */
  label: string | null;
  hidden: boolean;
  lang: string | null;
  sourceKind: BillingSourceKind | null;
  sourceId: string | null;
  /** The customer's reference of a source, as printed on its head. */
  sourceRef: string | null;
  sourceTextId: string | null;
  sourceVersion: number | null;
  editedAt: string | null;
}

export type NewDocumentPart = Pick<DocumentPart, 'kind'> & Partial<Omit<DocumentPart, 'id' | 'kind'>> & { id?: string };

interface PartRow {
  id: string;
  kind: PartKind;
  place: PartPlace;
  after_line_id: string | null;
  seq: number;
  bound: number;
  body: string | null;
  label: string | null;
  hidden: number;
  lang: string | null;
  source_kind: BillingSourceKind | null;
  source_id: string | null;
  source_ref: string | null;
  source_text_id: string | null;
  source_version: number | null;
  edited_at: string | null;
}

/** Every part of a document: head, table, foot; inside the table by the line it stands below, then `seq`. */
export function readDocumentParts(ctx: WorkspaceContext, documentId: string): DocumentPart[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT p.* FROM document_part p
         LEFT JOIN document_line l ON l.workspace_id = p.workspace_id AND l.id = p.after_line_id
        WHERE p.workspace_id = ? AND p.document_id = ?
        ORDER BY CASE p.place WHEN 'head' THEN 0 WHEN 'lines' THEN 1 ELSE 2 END, COALESCE(l.position, 0), p.seq, p.rowid`,
    )
    .all(ctx.workspaceId, documentId) as PartRow[];
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    place: r.place,
    afterLineId: r.after_line_id,
    seq: r.seq,
    bound: r.bound === 1,
    body: r.body,
    label: r.label,
    hidden: r.hidden === 1,
    lang: r.lang,
    sourceKind: r.source_kind,
    sourceId: r.source_id,
    sourceRef: r.source_ref,
    sourceTextId: r.source_text_id,
    sourceVersion: r.source_version,
    editedAt: r.edited_at,
  }));
}

/** Insert one part and return its id. A given `id` is kept (a restored state brings its own ids back). */
export function insertDocumentPart(ctx: WorkspaceContext, documentId: string, part: NewDocumentPart): string {
  const id = part.id ?? ctx.ids.next('dpart');
  ctx.store.db
    .prepare(
      `INSERT INTO document_part (id, workspace_id, document_id, kind, place, after_line_id, seq, bound, body, label, hidden, lang,
                                  source_kind, source_id, source_ref, source_text_id, source_version, edited_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ctx.workspaceId,
      documentId,
      part.kind,
      part.place ?? 'lines',
      (part.place ?? 'lines') === 'lines' ? (part.afterLineId ?? null) : null,
      part.seq ?? 0,
      part.bound === true ? 1 : 0,
      part.body ?? null,
      part.label ?? null,
      part.hidden === true ? 1 : 0,
      part.lang ?? null,
      part.sourceKind ?? null,
      part.sourceId ?? null,
      part.sourceRef ?? null,
      part.sourceTextId ?? null,
      part.sourceVersion ?? null,
      part.editedAt ?? null,
      ctx.clock.now(),
    );
  return id;
}

/** Remove every part of a document (a deleted draft, or a state that is written anew). */
export function deleteDocumentParts(ctx: WorkspaceContext, documentId: string): number {
  return ctx.store.db.prepare('DELETE FROM document_part WHERE workspace_id = ? AND document_id = ?').run(ctx.workspaceId, documentId).changes;
}
