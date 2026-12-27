/**
 * D346 (A11 US-A11.33): THE COST CENTRE OF A SALE. It stands on the document (`document.cost_center_id`), on a line where
 * the line has its own (`document_line.cost_center_id`, the line wins), and is booked on the revenue leg only (A02). The
 * name is the one bills use, `costCenterId`.
 *
 * What a person chooses must be an active cost centre of this book. What a draft or a copy already holds stays: archiving a
 * cost centre never makes a stored draft unwritable, and its issue meets the ledger's own rule (`costing.archived_posting`).
 */
import type { WorkspaceContext } from '../context.js';
import { err, type Err } from '../result.js';

interface Carrier {
  costCenterId?: unknown;
}

/** The cost centre a line is booked under: its own, else the document's. */
export function costCentreOf(line: { cost_center_id?: string | null }, doc: { cost_center_id?: string | null }): string | null {
  return line.cost_center_id ?? doc.cost_center_id ?? null;
}

const REASON = 'unknown or archived cost centre';

/** An unknown, foreign or archived cost centre, by field (and line). `held` are the ones the draft stands on already. */
export function costCentreRefusal(ctx: WorkspaceContext, head: unknown, lines: readonly Carrier[] | undefined, held: ReadonlySet<string> | 'copy' = new Set()): Err | null {
  const judge = (value: unknown, detail: Record<string, unknown>): Err | null => {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || value.length === 0) return err('invalid_input', { field: 'costCenterId', ...detail });
    const cc = ctx.store.db.prepare('SELECT archived FROM cost_center WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, value) as { archived: number } | undefined;
    if (cc !== undefined && (cc.archived !== 1 || held === 'copy' || held.has(value))) return null;
    return err('invalid_reference', { field: 'costCenterId', costCenterId: value, ...detail, reason: REASON });
  };
  const first = judge(head, {});
  if (first !== null || !Array.isArray(lines)) return first;
  for (const [index, line] of lines.entries()) {
    const refused = judge(line?.costCenterId, { line: index + 1 });
    if (refused !== null) return refused;
  }
  return null;
}

/** Every cost centre a stored draft names, on itself or on a line. */
export function heldCostCentres(ctx: WorkspaceContext, documentId: string): ReadonlySet<string> {
  const rows = ctx.store.db
    .prepare(
      `SELECT cost_center_id AS id FROM document WHERE workspace_id = ? AND id = ? AND cost_center_id IS NOT NULL
       UNION SELECT cost_center_id FROM document_line WHERE workspace_id = ? AND document_id = ? AND cost_center_id IS NOT NULL`,
    )
    .all(ctx.workspaceId, documentId, ctx.workspaceId, documentId) as { id: string }[];
  return new Set(rows.map((r) => r.id));
}

/**
 * A rewrite of the lines that does not speak of the cost centre keeps the one each line has (`own`: the stored line a sent
 * line is). Null clears it. Read before the lines are written.
 */
export function keepLineCostCentres<T extends { costCenterId?: string | null }>(ctx: WorkspaceContext, documentId: string, lines: readonly T[], own: readonly (string | undefined)[]): T[] {
  const stored = new Map(
    (ctx.store.db.prepare('SELECT id, cost_center_id AS cc FROM document_line WHERE workspace_id = ? AND document_id = ? AND cost_center_id IS NOT NULL').all(ctx.workspaceId, documentId) as { id: string; cc: string }[]).map((r) => [r.id, r.cc]),
  );
  if (stored.size === 0) return [...lines];
  return lines.map((line, index) => {
    const kept = line.costCenterId === undefined ? stored.get(own[index] ?? '') : undefined;
    return kept === undefined ? line : { ...line, costCenterId: kept };
  });
}
