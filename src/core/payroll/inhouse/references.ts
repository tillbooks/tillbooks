/**
 * Lohn L2 (Q00 "A reference into the book that is gone", r5 critic N1, r6 critic LOW h): a shadow row may name a book
 * row (an account, a cost centre, a project, a phase, a stored file). The book does not know: a hand-off verb deletes a
 * cost centre exactly as today, whatever the shadow names. The shadow side answers for it:
 *  - on WRITE, a reference to a row of ANOTHER workspace is refused `reference_other_workspace`, one to no row at all
 *    `not_found` (an account number the chart does not hold: `account_unmapped`);
 *  - on READ, every reference is resolved WITHIN the row's workspace, and a row whose master row is gone (or belongs to
 *    another workspace) is flagged `reference_missing`, naming the shadow table, the row and the column.
 * Reads only, through the book connection the context carries.
 */

import type { WorkspaceContext } from '../../context.js';
import { err } from '../../result.js';
import type { Result } from '../../result.js';
import type { InhouseTable } from './schema.js';

/** One reference that resolves to nothing in the row's workspace. */
export interface MissingReference {
  readonly table: string;
  readonly rowId: string;
  readonly column: string;
  readonly bookTable: string;
}

function exists(ctx: WorkspaceContext, bookTable: string, by: 'id' | 'number', value: string, scope: 'own' | 'any'): boolean {
  const col = by === 'id' ? 'id' : 'number';
  const sql = scope === 'own' ? `SELECT 1 AS p FROM "${bookTable}" WHERE ${col} = ? AND workspace_id = ?` : `SELECT 1 AS p FROM "${bookTable}" WHERE ${col} = ?`;
  const args = scope === 'own' ? [value, ctx.workspaceId] : [value];
  return ctx.store.db.prepare(sql).get(...args) !== undefined;
}

/**
 * The refusal of a write whose `values` (column -> value) name a book row outside the workspace, or null. A null or
 * absent value is no reference.
 */
export function refuseForeignReferences(ctx: WorkspaceContext, table: InhouseTable, values: Readonly<Record<string, unknown>>, fieldOf: (column: string) => string): Result | null {
  for (const ref of table.bookRefs) {
    const v = values[ref.column];
    if (v === null || v === undefined) continue;
    const value = String(v);
    if (exists(ctx, ref.table, ref.by, value, 'own')) continue;
    const field = fieldOf(ref.column);
    if (ref.by === 'id' && exists(ctx, ref.table, ref.by, value, 'any')) {
      return err('reference_other_workspace', { field, reason: 'a shadow row may name only a row of its own workspace' });
    }
    if (ref.table === 'account') return err('account_unmapped', { field, accountNumber: value });
    return err('not_found', { field });
  }
  return null;
}

/** The references of one stored shadow (or live) row that resolve to nothing in its workspace. */
export function missingReferences(ctx: WorkspaceContext, table: InhouseTable, tableName: string, row: Readonly<Record<string, unknown>>): MissingReference[] {
  const out: MissingReference[] = [];
  for (const ref of table.bookRefs) {
    const v = row[ref.column];
    if (v === null || v === undefined) continue;
    if (!exists(ctx, ref.table, ref.by, String(v), 'own')) out.push({ table: tableName, rowId: String(row.id), column: ref.column, bookTable: ref.table });
  }
  return out;
}

/** The warning a read carries for its missing references, or undefined when every reference resolves. */
export function referenceWarning(missing: readonly MissingReference[]): { code: 'reference_missing'; references: MissingReference[] } | undefined {
  return missing.length === 0 ? undefined : { code: 'reference_missing', references: [...missing] };
}
