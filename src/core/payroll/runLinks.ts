/**
 * Lohn L7: WHICH ROW OF THE BOOK BELONGS TO WHICH RUN computed in TILL. Only a book switched over holds the table, so in a book
 * whose provider computes the wages every answer here is «none». The in-house engine writes the rows (`runStore.ts`).
 */

import type { WorkspaceContext } from '../context.js';

/** A run computed in TILL as the source of its journal (the in-house engine names it, never a caller of a verb). */
export interface WageRunSource {
  readonly runId: string;
  /** The month the run is for: it is known, so no setting about provider files has a say in it. */
  readonly month: string;
}

/** The same run as the source of its payment. The people and amounts are those of its frozen lines, never of a caller. */
export interface NetPaySource extends WageRunSource {
  readonly kind: 'regular' | 'correction';
  /**
   * What a person owes the company whatever `payroll.negative_net` says (US-Q02.9): TILL computed the net, so nobody else can
   * record it. The rest of a negative net, if any, follows the setting.
   */
  readonly alwaysOwed: ReadonlyMap<string, { readonly amountMinor: number; readonly lineKind: 'negative_net' | 'catchup' }>;
}

/** `journal`: a row of `wage_journal_posts`; `pay_request`: of `payroll_net_pay_requests`; `pay`: of `payroll_net_pay_runs`; `answer`: of none. */
export type RunLinkKind = 'journal' | 'pay_request' | 'pay' | 'answer';

const held = (ctx: WorkspaceContext): boolean => ctx.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'payroll_run_links'").get() !== undefined;

/** The rows a run names, or the runs of a month, oldest first. */
export function linkedRows(ctx: WorkspaceContext, runs: string | readonly string[], kind: RunLinkKind): string[] {
  const ids = typeof runs === 'string' ? [runs] : runs;
  if (ids.length === 0 || !held(ctx)) return [];
  return (ctx.store.db.prepare(`SELECT target_id AS id FROM payroll_run_links WHERE workspace_id = ? AND kind = ? AND run_id IN (${ids.map(() => '?').join(', ')}) ORDER BY rowid`).all(ctx.workspaceId, kind, ...ids) as { id: string }[]).map((r) => r.id);
}

/** The run a row belongs to, or null: a row of a hand-off book, or one posted beside the runs. */
export function runOfRow(ctx: WorkspaceContext, kind: RunLinkKind, targetId: string): string | null {
  if (!held(ctx)) return null;
  const row = ctx.store.db.prepare('SELECT run_id AS id FROM payroll_run_links WHERE workspace_id = ? AND kind = ? AND target_id = ?').get(ctx.workspaceId, kind, targetId) as { id: string } | undefined;
  return row?.id ?? null;
}

/** The net-pay runs that paid a correction: each is a payment of its own and never «the run of the month» (US-Q04.40). */
export function correctionPayments(ctx: WorkspaceContext): ReadonlySet<string> {
  if (!held(ctx)) return new Set();
  const rows = ctx.store.db
    .prepare("SELECT l.target_id AS id FROM payroll_run_links l JOIN payroll_runs r ON r.workspace_id = l.workspace_id AND r.id = l.run_id WHERE l.workspace_id = ? AND l.kind = 'pay' AND r.run_kind = 'correction'")
    .all(ctx.workspaceId) as { id: string }[];
  return new Set(rows.map((r) => r.id));
}
