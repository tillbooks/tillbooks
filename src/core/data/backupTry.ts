/**
 * G04 item 22 (gap be-bak-drill): TRY A BACKUP, AND BE REMINDED TO.
 *
 * `check_backup` reads the file. This loads it: the same restore a person would run, into a fresh book in a folder of its
 * own that is removed right after, and then the books of the copy are held against those of the backup. The company, its
 * list of companies and this computer's book are not touched but for the line in the audit that says how it went.
 *
 * The audit is also the memory: the backup that was tried may be cleared long before the next try is due, its row with it.
 * A real restore of a listed backup proves as much, so it writes the same line (`portability.ts`, `restoreBackup`).
 */
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { settingInForce } from '../settings/settings.js';
import { upgradeOfThrowawayCopy } from '../store/generation.js';
import { SqliteStore } from '../store/sqlite-store.js';
import { makeBookScratch } from './bookScratch.js';
import { BACKUP_TRIED, BACKUP_TRY_FAILED, bookOfBundle, recordBackupTry, RESTORE_OR_IMPORT, restoreBackup, successOnly, answerMemoRefusal, type PortDeps } from './portability.js';

export const RESTORE_DRILLS = ['off', 'quarterly', 'halfyearly', 'yearly'] as const;
type Drill = (typeof RESTORE_DRILLS)[number];
const MONTHS: Readonly<Record<Exclude<Drill, 'off'>, number>> = { quarterly: 3, halfyearly: 6, yearly: 12 };

/** What is held against each other: every posted line with its account, in one order that no id decides. */
interface Books {
  entries: number;
  accounts: string;
}

function booksOf(db: Database.Database, workspaceId?: string): Books {
  const own = (alias: string): string => (workspaceId === undefined ? '' : `AND ${alias}.workspace_id = @workspaceId`);
  const args = workspaceId === undefined ? {} : { workspaceId };
  const { n } = db.prepare(`SELECT COUNT(*) AS n FROM journal_entry e WHERE e.status = 'posted' ${own('e')}`).get(args) as { n: number };
  const rows = db
    .prepare(
      `SELECT a.number AS number, COUNT(*) AS lines, SUM(l.base_debit_minor) AS debit, SUM(l.base_credit_minor) AS credit
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
        WHERE e.status = 'posted' ${own('e')} GROUP BY a.number ORDER BY a.number`,
    )
    .all(args);
  return { entries: n, accounts: JSON.stringify(rows) };
}

/** The restore into a book that nobody sees, and what its books say beside those of the backup. */
function tryRestore(deps: PortDeps, source: string): Result {
  const dir = makeBookScratch('try');
  const staged: NonNullable<PortDeps['shadowHandles']> = [];
  let scratch: SqliteStore | undefined;
  try {
    scratch = new SqliteStore({ location: join(dir, 'try.db'), clock: deps.clock, holdFile: null, beforeUpgrade: upgradeOfThrowawayCopy });
    scratch.db.pragma('synchronous = OFF'); // nobody opens it again
    const made = restoreBackup(
      { store: scratch, clock: deps.clock, ids: deps.ids, actor: 'studio', backupDir: dir, copyAuthority: RESTORE_OR_IMPORT, shadowStaging: 'caller', shadowHandles: staged },
      { source, newWorkspaceName: 'Probe', confirmed: true },
    );
    if (!made.ok) return made;
    const snap = new Database(join(source, 'data.sqlite'), { readonly: true, fileMustExist: true });
    try {
      const [before, after] = [booksOf(snap), booksOf(scratch.db, String(made.workspaceId))];
      return before.entries === after.entries && before.accounts === after.accounts ? ok({ entryCount: after.entries }) : err('restore_invariant_failed', { reason: 'books_differ' });
    } finally {
      snap.close();
    }
  } finally {
    for (const h of staged) h.discard();
    scratch?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Load one backup of the history to see that it comes back, and keep how it went in the audit. Idempotent per key. */
export function tryBackup(deps: PortDeps, input: { workspaceId: string; backupId: string; idempotencyKey?: string }): Result {
  const key = input.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const verb = 'try_backup';
  const before = deps.store.recallIdempotent<Result>(input.workspaceId, key, verb);
  if (before !== undefined) return before;
  const row = deps.store.db.prepare('SELECT storage_ref, kind, sha256 FROM backups WHERE id = ? AND workspace_id = ?').get(input.backupId, input.workspaceId) as { storage_ref: string; kind: string; sha256: string } | undefined;
  if (row === undefined) return err('backup_not_found', { backupId: input.backupId });
  if (row.kind !== 'backup') return err('restore_source_not_backup', { backupId: input.backupId });
  // Outside the transaction: the try takes as long as a restore, and nobody else has to wait for the book meanwhile.
  // Another backup in its place proves nothing about this one.
  const found = bookOfBundle(row.storage_ref);
  const seen = found !== undefined && found !== row.sha256 ? err('backup_corrupt', { reason: 'snapshot_hash_mismatch' }) : tryRestore(deps, row.storage_ref);
  return answerMemoRefusal(() => deps.store.rememberIdempotent(input.workspaceId, key, verb, successOnly(() => {
    const triedAt = recordBackupTry(deps, input.workspaceId, input.backupId, seen.ok ? BACKUP_TRIED : BACKUP_TRY_FAILED);
    return ok({
      backupId: input.backupId,
      restorable: seen.ok,
      finding: seen.ok ? 'restored' : seen.error,
      ...(seen.ok ? { entryCount: seen.entryCount } : { reason: seen.reason ?? null }),
      triedAt,
    });
  })));
}

export interface RestoreDrill {
  readonly every: Drill;
  /** The last backup of this company that came back, whoever tried or restored it. */
  readonly lastAt: string | null;
  /** From when on a try is due; null while nobody asked to be reminded. */
  readonly dueAt: string | null;
}

/** The same day some months later, or the last day of that month. */
function monthsLater(at: string, months: number): string {
  const d = new Date(at);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d.toISOString();
}

/** `backup.restore_drill`, and where the company stands with it. Never tried: due from the moment it was switched on. */
export function restoreDrill(ctx: WorkspaceContext): RestoreDrill {
  const { value, stale } = settingInForce<Drill>(ctx, 'backup.restore_drill');
  if (stale) throw new Error('backup.restore_drill: the stored value cannot be read');
  const { at } = ctx.store.db
    .prepare("SELECT MAX(at) AS at FROM audit_log WHERE workspace_id = ? AND entity_kind = 'backup' AND action = ? AND at <= ?")
    .get(ctx.workspaceId, BACKUP_TRIED, ctx.clock.now()) as { at: string | null };
  if (value === 'off') return { every: value, lastAt: at, dueAt: null };
  if (at !== null) return { every: value, lastAt: at, dueAt: monthsLater(at, MONTHS[value]) };
  const set = ctx.store.db.prepare("SELECT updated_at AS at FROM workspace_setting WHERE workspace_id = ? AND key = 'backup.restore_drill'").get(ctx.workspaceId) as { at: string } | undefined;
  return { every: value, lastAt: null, dueAt: set?.at ?? ctx.clock.now() };
}
