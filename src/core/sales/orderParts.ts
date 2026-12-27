/**
 * D03 US-D03.52: what stands between the lines of an order that came from a quote: its headings, texts, subtotals and page
 * breaks. Nothing is copied: an accepted quote does not change any more, so the order reads them from its own quote
 * (`sales_order.quote_id`), and a part has its place by the lines the order still has (`so_line.source_line_position`).
 * `sales_order.quote_texts` says that the order was made with them; an order from before has 0 and reads as it always did.
 *
 * A block runs from one heading to the next. A block none of whose lines is taken stays out with its heading and texts, on
 * the order (an option nobody picked) and on a part invoice alike. A part carries no amount: a heading's sum and a subtotal
 * are worked out from the lines where they are shown, so no total, no booking and no VAT figure reads this file.
 */
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import { insertDocumentPart, readDocumentParts, type DocumentPart } from './documentParts.js';
import { documentRows, rowOrder, tableRows, type TableRow } from './documentRows.js';

/** `carry` (default): title, reference, headings, texts and subtotals of the quote go on the order. `leave`: as before. */
export const QUOTE_TEXTS_SETTING = 'sales_orders.quote_texts';
export const carriesQuoteTexts = (ctx: WorkspaceContext): boolean => getSetting<string>(ctx, QUOTE_TEXTS_SETTING) !== 'leave';

interface OrderHead {
  quote_id: string | null;
  quote_texts?: number | null;
}
interface OrderLine {
  id: string;
  source_line_position?: number | null;
}

export type OrderTableRow<L> = { kind: 'line'; line: L } | { kind: 'part'; part: DocumentPart };

/** The rows whose block still holds a line, each line under its new id (`idOf` answers undefined for one not taken). */
function takenRows(rows: readonly TableRow[], idOf: (id: string) => string | undefined): TableRow[] {
  const out: TableRow[] = [];
  let block: TableRow[] = [];
  let taken = false; // the line above was taken, so its bound texts are too
  const close = (): void => {
    if (block.some((r) => r.kind === 'line')) out.push(...block);
    block = [];
  };
  for (const r of rows) {
    if (r.kind === 'part' && r.head) close();
    if (r.kind === 'line') {
      const id = idOf(r.id);
      taken = id !== undefined;
      if (id !== undefined) block.push({ kind: 'line', id });
    } else if (!r.bound || taken) block.push(r);
  }
  close();
  return out;
}

/**
 * A line the quote does not know (added on the order) stands with the line above it: below that line and its texts, before
 * the heading, subtotal or page break that follows, so it never slips into the next block.
 */
function belowItsNeighbour(rows: readonly TableRow[], known: ReadonlySet<string>, parts: ReadonlyMap<string, DocumentPart>): TableRow[] {
  const out: TableRow[] = [];
  for (const r of rows) {
    const above = r.kind === 'line' && !known.has(r.id) ? out.findLastIndex((o) => o.kind === 'line') : -1;
    if (above < 0) {
      out.push(r);
      continue;
    }
    let at = above + 1;
    while (at < out.length && parts.get((out[at] as TableRow).id)?.kind === 'text') at += 1;
    out.splice(at, 0, r);
  }
  return out;
}

/** Whether somebody put the quote's lines in another order. */
function resorted(rows: readonly TableRow[], lines: readonly OrderLine[]): boolean {
  const quoted = rows.filter((r) => r.kind === 'line').map((r) => r.id);
  const known = new Set(quoted);
  const now = lines.filter((l) => known.has(l.id)).map((l) => l.id);
  return quoted.some((id, i) => now[i] !== id);
}

/**
 * The table of an order whose lines were put in another order: each heading above its own lines while they still stand
 * together, and each text with the row it stood under. A subtotal and a page break say something about the lines that stood
 * above them, so they stay out, and so does every heading once one of them would stand above lines of another.
 */
function resortedRows(rows: readonly TableRow[], lineIds: readonly string[], isText: (id: string) => boolean): TableRow[] {
  const headOf = new Map<string, TableRow | null>();
  const texts = new Map<string, TableRow[]>();
  let head: TableRow | null = null;
  let above = '';
  for (const r of rows) {
    if (r.kind === 'line') headOf.set(r.id, head);
    else if (r.head) head = r;
    else {
      if (isText(r.id)) texts.set(above, [...(texts.get(above) ?? []), r]);
      continue;
    }
    above = r.id;
  }
  const runs: (TableRow | null)[] = [];
  for (const id of lineIds) {
    const own = headOf.get(id);
    if (own !== undefined && (runs.length === 0 || runs[runs.length - 1] !== own)) runs.push(own);
  }
  const together = new Set(runs).size === runs.length && runs.indexOf(null) <= 0;
  const withTexts = (r: TableRow): TableRow[] => [r, ...(texts.get(r.id) ?? [])];
  let now: TableRow | null = null;
  const out = [...(texts.get('') ?? [])];
  for (const id of lineIds) {
    const own = headOf.get(id);
    if (together && own !== undefined && own !== null && own !== now) out.push(...withTexts(own));
    if (own !== undefined) now = own;
    out.push(...withTexts({ kind: 'line', id }));
  }
  return out;
}

/** The table of an order as it is read: its lines in their own order with what stands between them. */
export function orderTable<L extends OrderLine>(ctx: WorkspaceContext, order: OrderHead, lines: readonly L[]): OrderTableRow<L>[] {
  const plain = lines.map((line): OrderTableRow<L> => ({ kind: 'line', line }));
  if (order.quote_id === null || order.quote_texts !== 1) return plain;
  const parts = new Map(readDocumentParts(ctx, order.quote_id).map((p) => [p.id, p]));
  if (parts.size === 0) return plain;
  const byPosition = new Map<number, string>();
  for (const l of lines) if (typeof l.source_line_position === 'number' && !byPosition.has(l.source_line_position)) byPosition.set(l.source_line_position, l.id);
  const positions = new Map(
    (ctx.store.db.prepare('SELECT id, position FROM document_line WHERE workspace_id = ? AND document_id = ?').all(ctx.workspaceId, order.quote_id) as { id: string; position: number }[]).map((l) => [l.id, l.position]),
  );
  const rows = takenRows(documentRows(ctx, order.quote_id), (id) => byPosition.get(positions.get(id) ?? -1));
  const placed = rowOrder(rows).parts.map((p) => ({ ...(parts.get(p.id) as DocumentPart), afterLineId: p.afterLineId, seq: p.seq, place: 'lines' as const }));
  const byId = new Map(lines.map((l) => [l.id, l]));
  const asRow = (r: TableRow): OrderTableRow<L> => (r.kind === 'line' ? { kind: 'line', line: byId.get(r.id) as L } : { kind: 'part', part: parts.get(r.id) as DocumentPart });
  if (resorted(rows, lines)) return resortedRows(rows, lines.map((l) => l.id), (id) => parts.get(id)?.kind === 'text').map(asRow);
  const known = new Set(byPosition.values());
  return belowItsNeighbour(tableRows(lines.map((l) => l.id), placed), known, parts).map(asRow);
}

/**
 * Put the order's parts on the invoice it becomes, for the lines this invoice bills. `billed` names, per invoice line in its
 * order, the order line it bills; an order line split over several (one per delivery or VAT day) holds what stands below it
 * under the last of them.
 */
export function copyOrderParts(ctx: WorkspaceContext, order: OrderHead, lines: readonly OrderLine[], invoiceId: string, billed: readonly { id: string; soLineId: string }[]): void {
  const table = orderTable(ctx, order, lines);
  const parts = new Map(table.flatMap((r) => (r.kind === 'part' ? [[r.part.id, r.part] as const] : [])));
  if (parts.size === 0) return;
  const last = new Map(billed.map((b) => [b.soLineId, b.id]));
  const rows = takenRows(
    table.map((r): TableRow => (r.kind === 'line' ? { kind: 'line', id: r.line.id } : { kind: 'part', id: r.part.id, bound: r.part.bound, head: r.part.kind === 'group' })),
    (id) => last.get(id),
  );
  for (const p of rowOrder(rows).parts) {
    const { id: _id, sourceKind: _k, sourceId: _s, sourceRef: _r, ...rest } = parts.get(p.id) as DocumentPart;
    void [_id, _k, _s, _r];
    insertDocumentPart(ctx, invoiceId, { ...rest, place: 'lines', afterLineId: p.afterLineId, seq: p.seq });
  }
}
