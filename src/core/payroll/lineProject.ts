/**
 * D285 KR1 (US-A01.K28) through the payroll door (D296 lint (a)): the wage journal's project per line, the one read
 * the ledger's link run (`../ledger/projectLine.ts`, `project_line_link`) needs of the payroll tables. Q01
 * lo-use-project keeps the project of a wage line in its own row (the post, the line's position, the account and the
 * line's net amounts, never a person); this answers those rows with the entry the post booked, so no file outside
 * `src/core/payroll/` names a payroll table.
 *
 * READS ONLY, §H-TENANT: both tables are read under the caller's workspace id, and the post is joined on it too, so a
 * row of another workspace (or one pointing at another workspace's post) is never answered.
 *
 * A leaf module (it imports only the context type), so the ledger's browser-pure closure stays browser-pure.
 */

import type { WorkspaceContext } from '../context.js';

/** One wage line's project: the line at `lineIndex` of the entry `postedEntryId`, on `accountId` with these amounts. */
export interface WageLineProject {
  readonly lineIndex: number;
  readonly projectId: string;
  readonly accountId: string;
  readonly debitMinor: number;
  readonly creditMinor: number;
  readonly postedEntryId: string;
}

/** Every wage line project row of this workspace, with the journal entry its post booked. */
export function wageLineProjects(ctx: WorkspaceContext): WageLineProject[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT r.line_index, r.project_id, r.account_id, r.debit_minor, r.credit_minor, w.posted_entry_id
         FROM wage_journal_line_project r
         JOIN wage_journal_posts w ON w.id = r.wage_journal_post_id AND w.workspace_id = r.workspace_id
        WHERE r.workspace_id = ?`,
    )
    .all(ctx.workspaceId) as { line_index: number; project_id: string; account_id: string; debit_minor: number; credit_minor: number; posted_entry_id: string }[];
  return rows.map((r) => ({
    lineIndex: r.line_index,
    projectId: r.project_id,
    accountId: r.account_id,
    debitMinor: r.debit_minor,
    creditMinor: r.credit_minor,
    postedEntryId: r.posted_entry_id,
  }));
}
