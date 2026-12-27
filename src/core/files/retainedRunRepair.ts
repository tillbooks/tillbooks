/**
 * Generation 37, once per book: the report runs that were to be kept before 22.12.2026 (F01 `retain`, OR 958f).
 *
 * `reports_run` linked the file BEFORE it wrote the run, E00 refused a link to a run that was not there, and the refusal
 * was dropped: the run named its file (`report_runs.document_id`), the file knew nothing of the run and carried no date,
 * and `reports_delete` took the run away. This says on the file what the link would have said.
 *
 * The date comes from E00's own arithmetic over the run's own day. A file somebody filed elsewhere since stays there and
 * is only given its date; an older version is only given its date, since a link belongs to the newest; a date set by hand
 * that reaches further stays; a file erased since is not made up. One audit row per file. A second run finds every date
 * in place and writes nothing.
 *
 * What a person filed on such a run is evidence of the same record from now on, like a file on any other posted record
 * (E00), so it gets the same date here. A row whose day or financial year cannot be read is left as it is: a book must
 * open whatever one row says.
 */

import type { Database } from 'better-sqlite3';

import type { WorkspaceContext } from '../context.js';
import { IS_HEAD } from './head.js';
import { accountingRecordDate, later, statutoryRetentionUntil } from './retention.js';
import { systemIdGen } from '../ids.js';
import { appendAuditLog } from '../ledger/auditLog.js';
import type { SqliteStore } from '../store/sqlite-store.js';

interface Kept {
  ws: string;
  run: string;
  file: string;
  entity_kind: string | null;
  head: number;
  retention_until: string | null;
  retention_source: string | null;
  statutory: string | null;
}

export function linkRetainedRuns(db: Database): number {
  const columns = new Set((db.pragma('table_info(stored_file)') as { name: string }[]).map((c) => c.name));
  if (!['retention_statutory_until', 'linked_by', 'linked_by_seat'].every((c) => columns.has(c))) return 0;
  const rows = db
    .prepare(
      `SELECT r.workspace_id AS ws, r.id AS run, f.id AS file, f.entity_kind, (f.id = r.document_id AND ${IS_HEAD('f')}) AS head,
              f.retention_until, f.retention_source, f.retention_statutory_until AS statutory
         FROM (SELECT workspace_id, id AS run, document_id AS file FROM report_runs WHERE document_id IS NOT NULL
               UNION
               SELECT a.workspace_id, k.id, a.id FROM stored_file a JOIN report_runs k ON k.id = a.entity_id AND k.workspace_id = a.workspace_id
                WHERE a.entity_kind = 'report_run' AND k.document_id IS NOT NULL) p
         JOIN report_runs r ON r.id = p.run AND r.workspace_id = p.workspace_id
         JOIN workspace w ON w.id = r.workspace_id
         JOIN stored_file f ON f.id = p.file AND f.workspace_id = r.workspace_id
        ORDER BY r.workspace_id, r.created_at, r.id, f.id`,
    )
    .all() as Kept[];
  const write = db.prepare(
    `UPDATE stored_file SET entity_kind = ?, entity_id = CASE WHEN ? THEN ? ELSE entity_id END, retention_until = ?, retention_source = ?,
            retention_statutory_until = ?, updated_at = ?, linked_by = CASE WHEN ? THEN 'system' ELSE linked_by END,
            linked_by_seat = CASE WHEN ? THEN 'machine' ELSE linked_by_seat END
      WHERE workspace_id = ? AND id = ?`,
  );
  const now = new Date().toISOString();
  // A file can stand on several runs: the longest date counts, and it is written once.
  const files = new Map<string, Kept & { due: string }>();
  for (const r of rows) {
    // E00's arithmetic reads the book's settings and nothing else of a context; a migration holds only the database.
    const ctx = { store: { db }, workspaceId: r.ws } as unknown as WorkspaceContext;
    const day = accountingRecordDate(ctx, 'report_run', r.run);
    if (day === null) continue;
    let due: string;
    try {
      due = statutoryRetentionUntil(ctx, day);
    } catch (x) {
      if (x instanceof RangeError) continue; // no such date
      throw x;
    }
    const key = JSON.stringify([r.ws, r.file]);
    const seen = files.get(key);
    if (seen === undefined) files.set(key, { ...r, due });
    else files.set(key, { ...(seen.head === 1 || r.head === 0 ? seen : r), due: due > seen.due ? due : seen.due });
  }
  let mended = 0;
  for (const r of files.values()) {
    const statutory = later(r.statutory, r.due);
    const until = later(r.retention_until, statutory);
    const link = r.entity_kind === null && r.head === 1 ? 1 : 0;
    if (link === 0 && statutory === r.statutory && until === r.retention_until) continue;
    write.run(link === 1 ? 'report_run' : r.entity_kind, link, r.run, until, until === r.retention_until ? r.retention_source : 'statutory_auto', statutory, now, link, link, r.ws, r.file);
    appendAuditLog({ store: { db } as SqliteStore, workspaceId: r.ws, ids: systemIdGen }, { entityKind: 'stored_file', entityId: r.file, action: 'file_retention', actor: 'system', at: now });
    mended += 1;
  }
  return mended;
}
