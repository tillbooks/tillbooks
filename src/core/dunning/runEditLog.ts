/**
 * D344 part 2 (US-A15.33): reading what was changed on a reminder run (`dunning_run_edit`). A leaf of the run view.
 */

import { caseWords } from '../debtors/caseWords.js';
import type { WorkspaceContext } from '../context.js';

export interface EditRow {
  id: string;
  document_id: string;
  seq: number;
  kind: 'level' | 'fee' | 'text' | 'taken_out' | 'put_back';
  old_value: string | null;
  new_value: string | null;
  reason: string | null;
  recorded_by: string;
  recorded_at: string;
}

/** An item as it stood when it was taken out: what putting it back restores. */
export interface TakenOut {
  readonly documentId: string;
  readonly level: 1 | 2 | 3;
  readonly feeMinor: number;
  readonly letterText: string | null;
  /** What its line said then, for the run's own list; a line taken out before these were kept has none. */
  readonly currency?: string;
  readonly overdueMinor?: number;
  readonly daysOverdue?: number;
  readonly dueDate?: string | null;
}

/** Every change of one run, in the order they were made. §H-TENANT. */
export function editsOf(ctx: WorkspaceContext, runId: string): EditRow[] {
  return ctx.store.db
    .prepare(
      `SELECT id, document_id, seq, kind, old_value, new_value, reason, recorded_by, recorded_at
         FROM dunning_run_edit WHERE workspace_id = ? AND run_id = ? ORDER BY seq`,
    )
    .all(ctx.workspaceId, runId) as EditRow[];
}

/** The levels a person chose on this run, by invoice: the newest recorded act counts. */
export function chosenLevels(ctx: WorkspaceContext, runId: string): Map<string, number> {
  return new Map(editsOf(ctx, runId).filter((e) => e.kind === 'level').map((e) => [e.document_id, Number(e.new_value)]));
}

/** The invoices out of the run now: taken out, and not put back since. */
export function takenOutOf(edits: readonly EditRow[]): TakenOut[] {
  const out = new Map<string, TakenOut>();
  for (const e of edits) {
    if (e.kind === 'put_back') out.delete(e.document_id);
    if (e.kind === 'taken_out') out.set(e.document_id, { ...(JSON.parse(e.old_value ?? '{}') as Omit<TakenOut, 'documentId'>), documentId: e.document_id });
  }
  return [...out.values()];
}

/**
 * The run view's part: what was changed and what is out. A changed text is named without its words here: the letter
 * carries them, and an erased customer's letter is withheld as a whole.
 */
export function runEditView(ctx: WorkspaceContext, runId: string): Record<string, unknown> {
  const edits = editsOf(ctx, runId);
  const words = caseWords(ctx);
  const invoice = ctx.store.db.prepare(
    `SELECT d.number AS number, d.contact_id AS debtorId, c.name AS debtorName
       FROM document d LEFT JOIN contact c ON c.id = d.contact_id AND c.workspace_id = d.workspace_id
      WHERE d.workspace_id = ? AND d.id = ?`,
  );
  const number = (value: string | null): number | null => (value === null ? null : Number(value));
  return {
    edits: edits.map((e) => ({
      documentId: e.document_id,
      kind: e.kind,
      oldValue: e.kind === 'level' || e.kind === 'fee' ? number(e.old_value) : null,
      newValue: e.kind === 'level' || e.kind === 'fee' ? number(e.new_value) : null,
      reason: words(e.document_id, e.reason),
      recordedBy: e.recorded_by,
      recordedAt: e.recorded_at,
    })),
    takenOut: takenOutOf(edits).map((o) => ({
      documentId: o.documentId,
      level: o.level,
      currency: o.currency ?? null,
      overdueMinor: o.overdueMinor ?? null,
      daysOverdue: o.daysOverdue ?? null,
      dueDate: o.dueDate ?? null,
      ...(invoice.get(ctx.workspaceId, o.documentId) as { number: string | null; debtorId: string | null; debtorName: string | null }),
    })),
  };
}
