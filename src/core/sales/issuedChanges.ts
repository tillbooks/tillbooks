/**
 * A10 US-A10.34: WHAT AN ISSUED DOCUMENT IS CALLED NOW. The one reader of `document_issued_change`.
 *
 * The books and the VAT read neither the customer's reference, nor the title, nor the internal note, so these three may be
 * put right after the issue. The `document` row keeps what was issued; `currentWords` lays the last change over it for a
 * reader who asks what stands there today. Whoever draws or sends the paper reads the snapshot and never comes here.
 *
 * WHO READS WHICH VALUE. The current one: whoever reads the document (`getDocumentNow`, `list_documents`), the current paper, a
 * duplicate and a series made from the invoice. Both: the search, and the check for a second invoice over the same order
 * (`customerReferencesOf`): a customer may write either. The issued one: the paper, the mail, the eBill, the QR code, and the
 * answer of every write (`getDocument`), because such an answer is stored under its key (`erasedWords.ts`).
 *
 * A leaf module (raw SQL alone), so `document.ts` can read it without a cycle. §H-TENANT on every query.
 */
import type { WorkspaceContext } from '../context.js';

/** The closed list, with the `document` column each field was issued in. */
export const ISSUED_CHANGE_FIELDS = { reference: 'customer_reference', title: 'title', notes: 'notes' } as const;
export type IssuedChangeField = keyof typeof ISSUED_CHANGE_FIELDS;

export interface IssuedChange {
  document_id: string;
  seq: number;
  field: IssuedChangeField;
  old_value: string | null;
  new_value: string | null;
  reason: string | null;
  changed_on: string;
  actor: string | null;
  created_at: string;
}

/** A row the erasure emptied says when and who, and nothing about the word. */
const emptied = (c: IssuedChange): boolean => c.old_value === null && c.new_value === null;

export function issuedChangesOf(ctx: WorkspaceContext, documentId: string): IssuedChange[] {
  return ctx.store.db
    .prepare('SELECT document_id, seq, field, old_value, new_value, reason, changed_on, actor, created_at FROM document_issued_change WHERE workspace_id = ? AND document_id = ? ORDER BY seq')
    .all(ctx.workspaceId, documentId) as IssuedChange[];
}

interface WordsRow {
  id: string;
  status: string;
  notes: string | null;
  title?: string | null;
  customer_reference?: string | null;
}

function laid<T extends WordsRow>(row: T, changes: readonly IssuedChange[]): T {
  const words: Partial<Record<string, string | null>> = {};
  for (const c of changes) if (!emptied(c)) words[ISSUED_CHANGE_FIELDS[c.field]] = c.new_value;
  return Object.keys(words).length === 0 ? row : { ...row, ...words };
}

/** The row with the words as they stand now; the very row when nothing was changed. */
export function currentWords<T extends WordsRow>(ctx: WorkspaceContext, row: T): T {
  return row.status === 'draft' ? row : laid(row, issuedChangesOf(ctx, row.id));
}

/** `currentWords` for a list: one read, however many rows. */
export function currentWordsOfAll<T extends WordsRow>(ctx: WorkspaceContext, rows: readonly T[]): readonly T[] {
  if (rows.length === 0) return rows;
  const byDocument = new Map<string, IssuedChange[]>();
  const all = ctx.store.db
    .prepare('SELECT document_id, seq, field, old_value, new_value, reason, changed_on, actor, created_at FROM document_issued_change WHERE workspace_id = ? ORDER BY document_id, seq')
    .all(ctx.workspaceId) as IssuedChange[];
  for (const c of all) byDocument.set(c.document_id, [...(byDocument.get(c.document_id) ?? []), c]);
  return byDocument.size === 0 ? rows : rows.map((r) => (byDocument.has(r.id) ? laid(r, byDocument.get(r.id)!) : r));
}

/** What `get_document` says beside the current words: the issued ones and every change, the latest last. */
export interface AfterIssue {
  issued: Partial<Record<IssuedChangeField, string | null>>;
  changes: { field: IssuedChangeField; from: string | null; to: string | null; on: string; at: string; actor: string | null; reason: string | null }[];
}

/** Undefined while nothing was changed, so such a document reads as it always did. `row` is the stored row, as issued. */
export function afterIssueOf(ctx: WorkspaceContext, row: WordsRow): AfterIssue | undefined {
  const changes = row.status === 'draft' ? [] : issuedChangesOf(ctx, row.id);
  if (changes.length === 0) return undefined;
  const issued: AfterIssue['issued'] = {};
  for (const c of changes) issued[c.field] = (row[ISSUED_CHANGE_FIELDS[c.field]] ?? null) as string | null;
  return {
    issued,
    changes: changes.map((c) => ({ field: c.field, from: c.old_value, to: c.new_value, on: c.changed_on, at: c.created_at, actor: c.actor, reason: c.reason })),
  };
}

/**
 * Every customer's reference a document is known by: the one it has now and the one on the paper that went out. The
 * check for a second invoice over the same order takes both. Empty when the document has none.
 */
export function customerReferencesOf(ctx: WorkspaceContext, documentId: string): string[] {
  const row = ctx.store.db
    .prepare('SELECT id, status, notes, title, customer_reference FROM document WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, documentId) as WordsRow | undefined;
  if (row === undefined) return [];
  const known = [currentWords(ctx, row).customer_reference, row.customer_reference].map((r) => (r ?? '').trim());
  return [...new Set(known.filter((r) => r !== ''))];
}

/** SQL for the search: what a correction made of one word of the document `doc` (a table or its alias); NULL where nothing was corrected. */
export const correctedWordSql = (doc: string, field: IssuedChangeField): string =>
  `(SELECT c.new_value FROM document_issued_change c WHERE c.workspace_id = ${doc}.workspace_id AND c.document_id = ${doc}.id AND c.field = '${field}' ORDER BY c.seq DESC LIMIT 1)`;
