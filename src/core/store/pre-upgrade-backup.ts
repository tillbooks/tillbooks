/**
 * THE COPY BEFORE A DATABASE UPGRADE.
 *
 * Opening a book that an older TILL wrote migrates it to this build's generation, in the open itself
 * (`SqliteStore`), and an older TILL then refuses the file (`core/store/generation.ts`). A `.tillbackup`
 * restores only into the same generation. So the one way back to the old version is a copy of the
 * book AS IT WAS, and until this module nothing on a person's own computer took one: only
 * `till-server upgrade` did, for a server.
 *
 * WHO DECIDES THAT A COPY IS DUE: the store, never this module. The store calls
 * `SqliteStoreOptions.beforeUpgrade` on the connection that is about to migrate, after that connection
 * has read the generation marker and before it changes anything (critic R1 F3: a look taken before
 * the open could not read a book with a hot rollback journal, so such a book was upgraded with no
 * copy). A new, current, newer or in-memory book never reaches this module.
 *
 * WHO TAKES A COPY. Two places upgrade a real book, and both call `backupBeforeUpgrade`:
 *   - a HOST (`till up`, `till mcp`, `till serve`, the Studio dev bridge), through
 *     `hostBeforeUpgrade` in `api/pre-upgrade-backup.ts`, into the host's backup folder;
 *   - a MANDATE COPY into an environment (`landscape/copy.ts`): it builds on a byte copy of the target's
 *     book and swaps it in, so it copies the TARGET's book, into that environment's own backup folder,
 *     at the last moment before the swap replaces it.
 * Every other opener of a book file says `refuseUpgrade` or `upgradeOfThrowawayCopy`
 * (`./generation.ts`), and a guard test refuses an opener that says nothing (critic R2 N1). This module
 * lives in the core so that both places can reach it; it knows nothing about hosts.
 *
 * WHAT IT WRITES: `<backup dir>/pre-upgrade/<UTC time>-generation-<n>/till.db` plus a `note.json`. The
 * copy is proven (integrity check, same generation) before the upgrade may go ahead.
 *
 * HOW THE COPY IS TAKEN. Through a second, READ-ONLY connection and `VACUUM INTO`: SQLite writes a new
 * file from one read snapshot, so the copy is consistent while another TILL process has the book open
 * and holds what sits in the WAL, and this module never opens the book for writing. The generation
 * marker travels with it (`VACUUM` copies `user_version`). The new file is in rollback-journal mode;
 * the TILL that opens it switches it to WAL as it does for any book.
 *
 * THE CHOICE (D172), `TILL_PRE_UPGRADE_BACKUP`:
 *   - `required` (default, and what any unknown value means): no copy, no upgrade. The open is
 *     refused with `PreUpgradeBackupError` and the book is not upgraded.
 *   - `try`: take the copy; when that fails, say so and upgrade anyway.
 *   - `off`: take none.
 * It is an environment variable and not a workspace setting because the moment it matters is the
 * moment the book does not open, so a setting stored inside the book could never be changed when
 * someone needs the other answer. It is not a file either (critic R1 F5): the engine reads no
 * machine-level settings file before it opens the book. `book.json` is the pointer to the adopted
 * book, written by the Studio, and `~/.till/app.json` belongs to the Mac launcher, which the engine
 * never reads. Every other choice that must be known before the book opens is an environment variable
 * too (`TILL_DB_PATH`, `TILL_BACKUP_DIR`, `TILL_SUPPORT_DIR`, `TILL_HOLD_FILE`), and the Mac app hands
 * its own environment to the server it starts, so the docs say how to set it there.
 *
 * NOTHING IS EVER DELETED HERE (critic R1 F1). An earlier cut kept "the newest three" and removed the
 * rest; ordered by folder name across every book that shares the backup folder, that could remove the
 * copy just taken, or another book's only way back. A copy is a person's way back, so it stays until
 * the person removes it. The one thing tidied is this module's own unfinished work: a `.tmp-<pid>-`
 * folder whose writer process is gone (a crashed copy, critic R1 F6).
 *
 * A BOOK HELD BY A SERVER UPGRADE gets no copy. That is the host's rule and lives with the host
 * (`hostBeforeUpgrade`), not here.
 *
 * WHAT A REFUSAL LEAVES. The book is not upgraded and holds what it held. Its bytes can still move:
 * closing the last connection of a WAL book checkpoints it, as any open and close of that book does
 * (critic R2 N3). The copy keeps every row under its rowid on the SQLite this build ships; SQLite's
 * own documentation does not promise that for a table without an INTEGER PRIMARY KEY (critic R2 N6).
 *
 * KNOWN LIMIT. The copy is taken just before the upgrade, not under the upgrade's own write lock. What
 * an OLDER TILL that is still running writes in the moment between the two is in the book and not in
 * the copy. The docs tell the person to stop every TILL, agent sessions included, before upgrading.
 */

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { bookGenerationOf } from './generation.js';
import { SCHEMA_GENERATION } from './schema.js';
import { shadowSnapshotAll } from '../payroll/inhouse/shadowStore.js';
import { fsyncDirectory, fsyncFile, makeDirectoryDurably, writeFileDurably } from './sqlite-store.js';

/** The folder under the backup directory that holds the copies. */
export const PRE_UPGRADE_DIR = 'pre-upgrade';

/** The environment variable that carries the choice, and its values. */
export const PRE_UPGRADE_BACKUP_ENV = 'TILL_PRE_UPGRADE_BACKUP';
export const PRE_UPGRADE_BACKUP_MODES = ['required', 'try', 'off'] as const;
export type PreUpgradeBackupMode = (typeof PRE_UPGRADE_BACKUP_MODES)[number];

/** The machine code of the refusal. */
export const PRE_UPGRADE_BACKUP_FAILED = 'pre_upgrade_backup_failed';

/** An unfinished copy: `.tmp-<pid of its writer>-<random>`. */
const UNFINISHED = /^\.tmp-(\d+)-[0-9a-f]+$/;

/**
 * How long an unfinished copy is left alone whatever its writer's pid says. A pid only means something
 * on the computer that wrote it: in a backup folder two computers share, the other one's copy in
 * progress looks like a dead writer's (critic R2 N4). No copy takes an hour.
 */
export const ABANDONED_AFTER_MS = 60 * 60 * 1000;

/** Thrown out of the store's open when the copy could not be written and the choice is `required`. */
export class PreUpgradeBackupError extends Error {
  readonly code = PRE_UPGRADE_BACKUP_FAILED;
  readonly dbPath: string;
  readonly backupDir: string;
  /** The folder the copy was to go into: `<backup dir>/pre-upgrade`. */
  readonly folder: string;
  /** Why the copy could not be written, as the system said it. */
  readonly detail: string;

  constructor(dbPath: string, backupDir: string, generation: number, cause: string) {
    super(
      [
        `This book was not upgraded: ${dbPath}`,
        `An older TILL wrote it (generation ${generation}; this TILL needs ${SCHEMA_GENERATION}). TILL saves a copy before it upgrades a book, and the copy could not be written to ${join(backupDir, PRE_UPGRADE_DIR)}: ${cause}`,
        `The book holds what it held. If the folder cannot be written or the disk has no room for a second copy of the book, fix that, then try again. To go ahead without a copy, start TILL once with ${PRE_UPGRADE_BACKUP_ENV}=off.`,
      ].join('\n'),
    );
    this.name = 'PreUpgradeBackupError';
    this.dbPath = dbPath;
    this.backupDir = backupDir;
    this.folder = join(backupDir, PRE_UPGRADE_DIR);
    this.detail = cause;
  }
}

export type PreUpgradeBackupOutcome =
  | { taken: true; path: string; dir: string; generation: number; sha256: string }
  | { taken: false; why: 'off' | 'failed' | 'current'; cause?: string };

export interface PreUpgradeBackupOptions {
  /** Where backups live (`resolveBackupDir()`); the copies go into its `pre-upgrade` folder. */
  backupDir: string;
  /** The environment the choice is read from. Default: this process's. */
  env?: NodeJS.ProcessEnv;
  /** The time the folder is named after. Default: now. */
  now?: Date;
  /** One line per thing worth telling the person. Default: stderr (stdout is the MCP wire). */
  log?: (line: string) => void;
}

/** The choice in force. Unknown or empty means the careful one. */
export function preUpgradeBackupMode(env: NodeJS.ProcessEnv = process.env): PreUpgradeBackupMode {
  const value = env[PRE_UPGRADE_BACKUP_ENV]?.trim().toLowerCase();
  return value === 'try' || value === 'off' ? value : 'required';
}

const two = (n: number): string => String(n).padStart(2, '0');
const stamp = (d: Date): string =>
  `${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}T${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}Z`;

const reasonOf = (e: unknown): string => (e instanceof Error ? (e.message.split('\n')[0] ?? e.name) : String(e));

/** sha256 of a file, read in pieces: a book with stored receipts can be larger than one read allows (critic R1 F2). */
export function sha256OfFile(path: string): string {
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(1 << 20);
  const fd = openSync(path, 'r');
  try {
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      hash.update(chunk.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * The proof, on the copy and never on the book: it is a whole database at the generation we set out
 * to keep. `current` when the copy is already at this build's generation or newer: another TILL
 * upgraded the book while it was being copied, so there is no old book left to keep. Throws otherwise.
 */
export function proveCopy(path: string, generation: number): 'ok' | 'current' {
  const copy = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const check = copy.pragma('integrity_check', { simple: true });
    if (check !== 'ok') throw new Error(`the copy failed its integrity check (${String(check)})`);
    const got = bookGenerationOf(copy);
    if (got >= SCHEMA_GENERATION) return 'current';
    if (got !== generation) throw new Error(`the copy is at generation ${got}, the book was at ${generation}`);
    return 'ok';
  } finally {
    copy.close();
  }
}

function processIsGone(pid: number): boolean {
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * Remove unfinished copies whose writer process is gone and that nobody has touched for an hour
 * (`ABANDONED_AFTER_MS`). Never throws, never touches a finished copy.
 */
function removeAbandonedWork(root: string, now: number): void {
  try {
    for (const d of readdirSync(root, { withFileTypes: true })) {
      const pid = d.isDirectory() ? UNFINISHED.exec(d.name)?.[1] : undefined;
      if (pid === undefined || !processIsGone(Number(pid))) continue;
      const dir = join(root, d.name);
      if (now - statSync(dir).mtimeMs >= ABANDONED_AFTER_MS) rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // Tidying is never a reason to stop.
  }
}

/** Write the copy and prove it. Returns the finished folder, or `current` (see `proveCopy`); throws on anything else. */
function writeCopy(dbPath: string, root: string, generation: number, now: Date): { dir: string; path: string; sha256: string; unread: readonly string[] } | 'current' {
  makeDirectoryDurably(root);
  removeAbandonedWork(root, Date.now());
  const tmp = join(root, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  mkdirSync(tmp);
  try {
    const target = join(tmp, 'till.db');
    const src = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      src.prepare('VACUUM INTO ?').run(target);
    } finally {
      src.close();
    }
    if (proveCopy(target, generation) === 'current') {
      rmSync(tmp, { recursive: true, force: true });
      return 'current';
    }
    fsyncFile(target);
    // Lohn L2 (Q00 "The seam", r7 LOW n): every shadow payroll file beside the book goes into the same folder, before
    // the folder takes its name: a copy that fails leaves no half-made folder behind.
    const { unread } = shadowSnapshotAll(dbPath, tmp);
    const sha256 = sha256OfFile(target);
    writeFileDurably(
      join(tmp, 'note.json'),
      `${JSON.stringify({ what: 'TILL book, copied before a database upgrade', file: 'till.db', sha256, fromGeneration: generation, toGeneration: SCHEMA_GENERATION, takenAt: now.toISOString(), book: dbPath }, null, 1)}\n`,
    );
    // The name is taken by the rename itself, never by a look first: two TILLs that start in the same
    // second each get their own folder (a rename onto a folder that holds something fails).
    const base = `${stamp(now)}-generation-${generation}`;
    for (let n = 1; ; n += 1) {
      const dir = join(root, n === 1 ? base : `${base}-${n}`);
      try {
        renameSync(tmp, dir);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if ((code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'EPERM' || code === 'EISDIR' || code === 'ENOTDIR') && n < 1000) continue;
        throw e;
      }
      fsyncDirectory(root);
      return { dir, path: join(dir, 'till.db'), sha256, unread };
    }
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

/**
 * Save a copy of the book at `dbPath`, which is about to be upgraded from `generation`. A host calls
 * it from the store's `beforeUpgrade`; a mandate copy calls it just before its swap. Throws
 * `PreUpgradeBackupError` only when the copy could not be written and the choice is `required`.
 */
export function backupBeforeUpgrade(dbPath: string, generation: number, opts: PreUpgradeBackupOptions): PreUpgradeBackupOutcome {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((line: string): void => void process.stderr.write(`${line}\n`));
  const mode = preUpgradeBackupMode(env);
  if (mode === 'off') {
    log(`TILL is upgrading the book with no copy saved first (${PRE_UPGRADE_BACKUP_ENV}=off): ${dbPath}`);
    return { taken: false, why: 'off' };
  }
  const root = join(opts.backupDir, PRE_UPGRADE_DIR);
  try {
    const made = writeCopy(dbPath, root, generation, opts.now ?? new Date());
    if (made === 'current') {
      log(`Another TILL upgraded the book while this one was copying it, so there is no older book to keep: ${dbPath}`);
      return { taken: false, why: 'current' };
    }
    for (const path of made.unread) log(`A payroll test file could not be read and is not in the copy; it stays where it is: ${path}`);
    log(`TILL saved a copy of the book before upgrading it (generation ${generation} to ${SCHEMA_GENERATION}): ${made.path}`);
    return { taken: true, path: made.path, dir: made.dir, generation, sha256: made.sha256 };
  } catch (e) {
    const cause = reasonOf(e);
    if (mode === 'required') throw new PreUpgradeBackupError(dbPath, opts.backupDir, generation, cause);
    log(`TILL could not save a copy of the book before upgrading it (${cause}). ${PRE_UPGRADE_BACKUP_ENV}=try: upgrading with no copy.`);
    return { taken: false, why: 'failed', cause };
  }
}
