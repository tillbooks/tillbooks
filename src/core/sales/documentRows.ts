/**
 * D315 (A10 §12): THE ORDER OF A DOCUMENT'S TABLE, and the one placement rule. A document's table is one list of rows:
 * its lines and the parts that stand between them (source heads, texts, subtotals, page breaks). A line stores its
 * `position`, a part the line it stands below (`after_line_id`) and its `seq` there; this module turns both into the
 * list a person sees and back. Every writer that adds, moves or removes a row (the editor, the pull) goes through it.
 *
 * THE RULES
 *  - `after` names a ROW, a line or a part, or null for the first place. What is placed lands directly below that row.
 *  - A bound part (a text of its article) always stays with its line: a line is never put between a line and its bound
 *    parts, it moves with them and is removed with them.
 *  - A line put between two parts takes the parts below it along as its own. A removed line leaves its unbound parts
 *    where they stand. Both follow from the list; nothing is re-pointed by hand.
 *
 * Pure down to `documentRows`; what follows reads and writes `document_part` (§H-TENANT, no amount).
 */
import type { WorkspaceContext } from '../context.js';
import { insertDocumentPart, readDocumentParts, type DocumentPart } from './documentParts.js';

export type TableRow =
  | { readonly kind: 'line'; readonly id: string }
  | { readonly kind: 'part'; readonly id: string; readonly bound: boolean; readonly head: boolean };

type PlacedPart = Pick<DocumentPart, 'id' | 'kind' | 'place' | 'afterLineId' | 'seq' | 'bound'>;

/** The row of a part. A `group` is a head: a block runs from it to the next head. */
export function partRow(part: Pick<DocumentPart, 'id' | 'kind' | 'bound'>): TableRow {
  return { kind: 'part', id: part.id, bound: part.bound, head: part.kind === 'group' };
}

/** The table as seen: `parts` in stored order; a part whose line is unknown stands first, as `readDocumentParts` reads it. */
export function tableRows(lineIds: readonly string[], parts: readonly PlacedPart[]): TableRow[] {
  const known = new Set(lineIds);
  const below = new Map<string | null, PlacedPart[]>();
  for (const p of parts) {
    if (p.place !== 'lines') continue;
    const at = p.afterLineId !== null && known.has(p.afterLineId) ? p.afterLineId : null;
    below.set(at, [...(below.get(at) ?? []), p]);
  }
  const of = (at: string | null): TableRow[] => [...(below.get(at) ?? [])].sort((a, b) => a.seq - b.seq).map(partRow);
  return [...of(null), ...lineIds.flatMap((id): TableRow[] => [{ kind: 'line', id }, ...of(id)])];
}

/** What a list stores: the lines in order, and per part the line above it and its place there. */
export function rowOrder(rows: readonly TableRow[]): { lines: string[]; parts: { id: string; afterLineId: string | null; seq: number }[] } {
  const lines: string[] = [];
  const parts: { id: string; afterLineId: string | null; seq: number }[] = [];
  let above: string | null = null;
  let seq = 0;
  for (const row of rows) {
    if (row.kind === 'line') {
      lines.push(row.id);
      above = row.id;
      seq = 0;
    } else {
      parts.push({ id: row.id, afterLineId: above, seq });
      seq += 1;
    }
  }
  return { lines, parts };
}

/** Whether the run of parts that starts at `at` still holds a bound one before the next line. */
function boundAhead(rows: readonly TableRow[], at: number): number {
  let end = at;
  for (let i = at; i < rows.length; i += 1) {
    const row = rows[i] as TableRow;
    if (row.kind === 'line') break;
    if (row.bound) end = i + 1;
  }
  return end;
}

/**
 * Put `block` directly below the row `after` (null: first). A block that holds a line steps over the bound parts of the
 * line above. Answers null when `after` names no row.
 */
export function placeRows(rows: readonly TableRow[], block: readonly TableRow[], after: string | null): TableRow[] | null {
  let at = 0;
  if (after !== null) {
    const index = rows.findIndex((r) => r.id === after);
    if (index < 0) return null;
    at = index + 1;
  }
  if (block.some((r) => r.kind === 'line')) at = boundAhead(rows, at);
  return [...rows.slice(0, at), ...block, ...rows.slice(at)];
}

/** A row and what always goes with it: a line with its bound parts, a part alone. Empty when the id names no row. */
export function rowWithBound(rows: readonly TableRow[], id: string): TableRow[] {
  const index = rows.findIndex((r) => r.id === id);
  const row = rows[index];
  if (row === undefined) return [];
  if (row.kind === 'part') return [row];
  const out: TableRow[] = [row];
  for (let i = index + 1; i < rows.length; i += 1) {
    const next = rows[i] as TableRow;
    if (next.kind === 'line') break;
    if (next.bound) out.push(next);
  }
  return out;
}

/** A head and everything up to the next head. Empty when the id names no head. */
export function blockOf(rows: readonly TableRow[], headId: string): TableRow[] {
  const index = rows.findIndex((r) => r.id === headId);
  const head = rows[index];
  if (head === undefined || head.kind !== 'part' || !head.head) return [];
  let end = index + 1;
  while (end < rows.length && !((rows[end] as TableRow).kind === 'part' && (rows[end] as { head?: boolean }).head === true)) end += 1;
  return rows.slice(index, end);
}

/** The list without these rows. */
export function withoutRows(rows: readonly TableRow[], gone: readonly TableRow[]): TableRow[] {
  const ids = new Set(gone.map((r) => r.id));
  return rows.filter((r) => !ids.has(r.id));
}

/** The table of a stored document, in the order seen. */
export function documentRows(ctx: WorkspaceContext, documentId: string): TableRow[] {
  const lines = ctx.store.db
    .prepare('SELECT id FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position, rowid')
    .all(ctx.workspaceId, documentId) as { id: string }[];
  return tableRows(lines.map((l) => l.id), readDocumentParts(ctx, documentId));
}

/**
 * Store where the parts of a table stand. The lines' own `position` is the line writer's (`updateDocument`), called
 * with the lines of `rowOrder(rows)` in the same transaction.
 */
export function storeRowOrder(ctx: WorkspaceContext, documentId: string, rows: readonly TableRow[]): void {
  const place = ctx.store.db.prepare(
    "UPDATE document_part SET after_line_id = ?, seq = ? WHERE workspace_id = ? AND document_id = ? AND id = ? AND place = 'lines'",
  );
  for (const p of rowOrder(rows).parts) place.run(p.afterLineId, p.seq, ctx.workspaceId, documentId, p.id);
}

/** The table as an answer names it: each row by its line or its part. */
export function rowRefs(rows: readonly TableRow[]): ({ line: string } | { part: string })[] {
  return rows.map((r) => (r.kind === 'line' ? { line: r.id } : { part: r.id }));
}

/** The rows and parts of a document, as every read of one document answers them. */
export function documentTable(ctx: WorkspaceContext, documentId: string): { rows: ({ line: string } | { part: string })[]; parts: DocumentPart[] } {
  return { rows: rowRefs(documentRows(ctx, documentId)), parts: readDocumentParts(ctx, documentId) };
}

/** The source heads (a head a pull wrote) that stood above a line before and stand above none now. */
export function emptiedSourceHeads(before: readonly TableRow[], after: readonly TableRow[], parts: readonly Pick<DocumentPart, 'id' | 'sourceKind'>[]): string[] {
  const holds = (rows: readonly TableRow[], id: string): boolean => blockOf(rows, id).some((r) => r.kind === 'line');
  return parts.filter((p) => p.sourceKind !== null && holds(before, p.id) && !holds(after, p.id)).map((p) => p.id);
}

/** A table before its lines are rewritten: what `repointTable` needs to find each line again. */
export interface CapturedTable {
  rows: TableRow[];
  lines: { id: string; position: number; itemId: string | null; description: string | null }[];
}

/** Read a draft's table before a rewrite; null when no part stands between its lines (nothing to follow). */
export function captureTable(ctx: WorkspaceContext, documentId: string): CapturedTable | null {
  if (!readDocumentParts(ctx, documentId).some((p) => p.place === 'lines')) return null;
  return { rows: documentRows(ctx, documentId), lines: linesOf(ctx, documentId) };
}

function linesOf(ctx: WorkspaceContext, documentId: string): CapturedTable['lines'] {
  return ctx.store.db
    .prepare('SELECT id, position, item_id AS itemId, description FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position, rowid')
    .all(ctx.workspaceId, documentId) as CapturedTable['lines'];
}

/**
 * After a rewrite by a caller who sends lines and knows no parts (`update_document`, `quotes_update`): each part
 * follows the line it stood below. A line is found by its id (`kept`), else by article and text among the lines sent
 * without one, the same position first. A line that is gone takes its bound parts along and leaves the others below the
 * line before it; a source head left without a line goes with its last one.
 */
export function repointTable(ctx: WorkspaceContext, documentId: string, was: CapturedTable, kept: ReadonlySet<string>): void {
  const now = linesOf(ctx, documentId);
  const free = new Set(now.filter((l) => !kept.has(l.id)).map((l) => l.id));
  const moved = new Map<string, string>();
  for (const old of was.lines) {
    if (kept.has(old.id)) {
      moved.set(old.id, old.id);
      continue;
    }
    const same = now.filter((l) => free.has(l.id) && l.itemId === old.itemId && l.description === old.description);
    const match = same.find((l) => l.position === old.position) ?? same[0];
    if (match === undefined) continue;
    free.delete(match.id);
    moved.set(old.id, match.id);
  }
  const below = new Map<string | null, TableRow[]>();
  const gone: string[] = [];
  let at: string | null = null;
  let dead = false;
  for (const row of was.rows) {
    if (row.kind === 'line') {
      const to = moved.get(row.id);
      dead = to === undefined;
      if (to !== undefined) at = to;
    } else if (row.bound && dead) gone.push(row.id);
    else below.set(at, [...(below.get(at) ?? []), row]);
  }
  const rows: TableRow[] = [...(below.get(null) ?? []), ...now.flatMap((l): TableRow[] => [{ kind: 'line', id: l.id }, ...(below.get(l.id) ?? [])])];
  gone.push(...emptiedSourceHeads(was.rows, rows, readDocumentParts(ctx, documentId)));
  removeParts(ctx, documentId, gone);
  storeRowOrder(ctx, documentId, rows.filter((r) => !gone.includes(r.id)));
}

/** Remove parts by id. */
export function removeParts(ctx: WorkspaceContext, documentId: string, ids: readonly string[]): void {
  const remove = ctx.store.db.prepare('DELETE FROM document_part WHERE workspace_id = ? AND document_id = ? AND id = ?');
  for (const id of ids) remove.run(ctx.workspaceId, documentId, id);
}

/** Why a document's parts are copied; the line copy of `document.ts` knows the same purposes. */
export type PartCopyPurpose = 'revise' | 'duplicate' | 'convert' | 'credit';

/**
 * The parts a new draft takes along with the lines it copied (A10 §12 «What a copy carries»). `lineIds` maps a source
 * line to its copy; a source line that is not in it was not taken, and its bound texts stay behind with it.
 *  - A duplicate and a revision take every part, the head and foot texts too; a conversion and a credit note take what
 *    stands in the table, because the texts above and below it were written for the other document.
 *  - A copy bills no source: a source head becomes a plain group, and a duplicate leaves it out.
 *  - A credit note leaves page breaks out, and every copy a head that would stand above no line.
 *  - A text or a subtotal of its own belongs to the block it stands in (from a head to the next, or the rows before the
 *    first head): a credit note takes it along when it credits a line of that block, also when the line right above it is
 *    not credited, and leaves it behind with a block it does not credit. `leave` names heads that did not print there.
 */
export function copyParts(ctx: WorkspaceContext, input: { from: string; to: string; lineIds: ReadonlyMap<string, string>; purpose: PartCopyPurpose; leave?: ReadonlySet<string> }): void {
  const parts = readDocumentParts(ctx, input.from);
  if (parts.length === 0) return;
  const whole = input.purpose === 'duplicate' || input.purpose === 'revise';
  const rows = documentRows(ctx, input.from);
  const takes = (r: TableRow): boolean => r.kind === 'line' && input.lineIds.has(r.id);
  const headAbove = (id: string): number => rows.slice(0, rows.findIndex((r) => r.id === id)).findLastIndex((r) => r.kind === 'part' && r.head);
  const inTakenBlock = (id: string): boolean => {
    const head = headAbove(id);
    const next = rows.findIndex((r, i) => i > head && r.kind === 'part' && r.head);
    return rows.slice(head + 1, next < 0 ? rows.length : next).some(takes);
  };
  const taken = (p: DocumentPart): boolean => {
    if (p.place !== 'lines') return whole;
    if (input.leave?.has(p.id) === true) return false;
    if (p.bound && (p.afterLineId === null || !input.lineIds.has(p.afterLineId))) return false;
    if (p.kind === 'page_break') return input.purpose !== 'credit';
    if (p.kind !== 'group') return input.purpose !== 'credit' || p.bound || inTakenBlock(p.id);
    if (p.sourceKind !== null && input.purpose === 'duplicate') return false;
    return blockOf(rows, p.id).some(takes);
  };
  const copied = new Map<string, string>();
  for (const p of parts) {
    if (!taken(p)) continue;
    const { id, afterLineId: _a, sourceKind: _k, sourceId: _s, sourceRef, ...rest } = p;
    void _a;
    void _k;
    void _s;
    copied.set(id, insertDocumentPart(ctx, input.to, input.purpose === 'credit' ? { ...rest, sourceRef } : rest));
  }
  const order: TableRow[] = [];
  for (const r of rows) {
    const id = r.kind === 'line' ? input.lineIds.get(r.id) : copied.get(r.id);
    if (id !== undefined) order.push({ ...r, id });
  }
  storeRowOrder(ctx, input.to, order);
}
