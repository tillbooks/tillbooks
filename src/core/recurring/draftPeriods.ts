/**
 * US-A12.38, vat-day-design.md part 3: what a document made by a Serie covers, written once when it is made.
 *
 * One row per period, one document per period (`recurring_draft_period`). The run, the coming runs, the preview, the dry run
 * and the skip read these rows. Nothing works them out again from the Serie, which a person may have changed since, nor from
 * the lines, which a person may have edited. `head_key` is the period the document was made for: only its run may issue the
 * document. The rows outlive a draft that was discarded (`document_id` is empty then): its periods were discarded with it.
 *
 * A document from before the table has no rows. The Serie's record of its last draft (`one_off_draft`) then says the same thing in
 * the same place, and before that record the run log: a run leaves the fingerprint of the draft it made on its row, nobody
 * else's document gets one, and the row outlives a discarded draft. So whoever asks for a period gets one answer, also in a book
 * restored from an older backup. `writeCover` makes rows of it as soon as a run or a change looks at the Serie.
 */
import type { WorkspaceContext } from '../context.js';
import { documentStatus, lastDraft } from './oneOff.js';

export interface DraftCover {
  /** The period the document was made for. */
  head: string;
  /** Empty when the draft was discarded. */
  documentId: string | null;
  /** Every period on the document, in order, the head first. */
  periods: string[];
}

/** What is written about a document; `periods` is missing where only the run log names it. */
export type KeptCover = Omit<DraftCover, 'periods'> & { periods?: string[] };

/** The document that was made for this period, as written when it was made; undefined when none was. */
export function keptCover(ctx: WorkspaceContext, scheduleId: string, period: string): KeptCover | undefined {
  const row = ctx.store.db
    .prepare('SELECT head_key AS head, document_id AS documentId FROM recurring_draft_period WHERE workspace_id = ? AND schedule_id = ? AND period_key = ?')
    .get(ctx.workspaceId, scheduleId, period) as { head: string; documentId: string | null } | undefined;
  if (row === undefined) {
    const last = lastDraft(ctx, scheduleId);
    if (last === undefined || (last.period !== period && !last.ahead.includes(period))) return loggedDraft(ctx, scheduleId, period);
    return { head: last.period, documentId: documentStatus(ctx, last.documentId) === null ? null : last.documentId, periods: [last.period, ...last.ahead] };
  }
  const periods = ctx.store.db
    .prepare('SELECT period_key FROM recurring_draft_period WHERE workspace_id = ? AND schedule_id = ? AND head_key = ? ORDER BY period_key')
    .pluck()
    .all(ctx.workspaceId, scheduleId, row.head) as string[];
  return { ...row, periods };
}

/** The draft a run made for this period, by its fingerprint in the run log. */
function loggedDraft(ctx: WorkspaceContext, scheduleId: string, period: string): KeptCover | undefined {
  const row = ctx.store.db
    .prepare(
      `SELECT document_id AS documentId FROM recurring_run_log
        WHERE workspace_id = ? AND schedule_id = ? AND period_key = ? AND draft_fingerprint IS NOT NULL
        ORDER BY ran_at DESC, rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, scheduleId, period) as { documentId: string | null } | undefined;
  return row === undefined ? undefined : { head: period, documentId: row.documentId };
}

/** Makes rows of what an older version kept elsewhere; a period that has its row keeps it. */
export function writeCover(ctx: WorkspaceContext, scheduleId: string, cover: DraftCover): void {
  const insert = ctx.store.db.prepare(
    'INSERT OR IGNORE INTO recurring_draft_period (workspace_id, schedule_id, period_key, head_key, document_id, made_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const period of cover.periods) insert.run(ctx.workspaceId, scheduleId, period, cover.head, cover.documentId, ctx.clock.now());
}

/** Writes what a new document covers, in the transaction that makes it. False: one of the periods is on a document already. */
export function keepCover(ctx: WorkspaceContext, scheduleId: string, documentId: string, periods: readonly [string, ...string[]]): boolean {
  if (periods.some((period) => keptCover(ctx, scheduleId, period) !== undefined)) return false;
  const insert = ctx.store.db.prepare(
    'INSERT INTO recurring_draft_period (workspace_id, schedule_id, period_key, head_key, document_id, made_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const period of periods) insert.run(ctx.workspaceId, scheduleId, period, periods[0], documentId, ctx.clock.now());
  return true;
}
