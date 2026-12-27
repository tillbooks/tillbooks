/**
 * D344 part 2: the words typed beside invoices and reminders, for the ONE erasure of typed words
 * (`../sales/customerStandingErase.ts`), which takes their sentences out of every copy in the book. The rows themselves are
 * append-only and retained; every read withholds their words (`./caseWords.ts`). §H-TENANT on every table of every join.
 */

import type { WorkspaceContext } from '../context.js';

export interface CaseTexts {
  /** Why: more time, an amount held back, a changed reminder, a letter posted all the same, a run that handles credits another way. */
  readonly reasons: string[];
  /** What a person added to the letter itself: written TO the customer, so it can repeat what every letter says. */
  readonly letters: string[];
}

/** The words beside `contactIds`, or beside everybody else. */
export function caseTexts(ctx: WorkspaceContext, contactIds: readonly string[], who: 'theirs' | 'others'): CaseTexts {
  if (contactIds.length === 0) return { reasons: [], letters: [] };
  const whom = `${who === 'theirs' ? 'IN' : 'NOT IN'} (${contactIds.map(() => '?').join(', ')})`;
  const texts = (sql: string): string[] =>
    (ctx.store.db.prepare(sql).all(ctx.workspaceId, ...contactIds) as Record<string, string | null>[])
      .flatMap((row) => Object.values(row))
      .filter((t): t is string => typeof t === 'string' && t.trim() !== '');
  const beside = (columns: string, table: string, only = ''): string =>
    `SELECT ${columns} FROM ${table} x JOIN document d ON d.id = x.document_id AND d.workspace_id = x.workspace_id WHERE x.workspace_id = ? AND d.contact_id ${whom}${only}`;
  return {
    reasons: [
      ...texts(beside('x.reason', 'invoice_due_extension')),
      ...texts(beside('x.note, x.settle_note', 'invoice_held_back')),
      ...texts(beside('x.reason', 'dunning_run_edit')),
      ...texts(`SELECT DISTINCT p.reason FROM dunning_posting p JOIN dunning_item i ON i.id = p.item_id AND i.workspace_id = p.workspace_id
                 WHERE p.workspace_id = ? AND i.debtor_id ${whom}`),
      // Typed for the run, which names this customer among others.
      ...texts(`SELECT DISTINCT c.override_reason FROM dunning_credit c JOIN dunning_item i ON i.run_id = c.run_id AND i.workspace_id = c.workspace_id
                 WHERE c.workspace_id = ? AND i.debtor_id ${whom}`),
    ],
    letters: [
      // A level and a fee are figures, never words.
      ...texts(beside('x.old_value, x.new_value', 'dunning_run_edit', " AND x.kind = 'text'")),
      ...texts(beside("json_extract(x.old_value, '$.letterText')", 'dunning_run_edit', " AND x.kind = 'taken_out'")),
      ...texts(`SELECT i.letter_text FROM dunning_item i WHERE i.workspace_id = ? AND i.debtor_id ${whom}`),
    ],
  };
}
