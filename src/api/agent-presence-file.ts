/**
 * How the Studio's process learns that an agent on `till mcp` (stdio) has its book open
 * (docs/planning/2026-12-26-stdio-agent-presence.md).
 *
 * The stdio server and `till up` are two processes on one book, and presence lives in the memory of one. So the stdio
 * process keeps a small file beside `up.lock`, `<support dir>/agents/<pid>.json`, and the Studio's process reads the files
 * that name ITS book and a living process. Nothing is written to the book: presence is not an accounting fact and must
 * not travel in a backup.
 *
 * Any program of the same user can write into that directory, so a file is a CLAIM. This module checks its shape, its
 * name, its book and its process; what it says an agent MADE is checked against the book by the reader
 * (`agent-presence.ts`), never believed.
 */

import { join, resolve } from 'node:path';
import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';

import { isProcessAlive } from './up-lock.js';
import { readOwnerOnlyFile, writeOwnerOnlyFile } from './studio-key-store.js';

export const AGENTS_DIR = 'agents';
/** A file nobody refreshed for this long is removed, whatever its pid says (a pid can be taken by another program). */
export const PRESENCE_STALE_MS = 7 * 24 * 60 * 60 * 1000;
const FILE_NAME = /^([1-9][0-9]{0,9})\.json$/;
const MADE_MAX = 20;
const TEXT_MAX = 200;
/** A presence file is a few hundred bytes. A larger one is not read at all. */
export const PRESENCE_FILE_MAX_BYTES = 64 * 1024;

export type PresenceMade = { readonly verb: string; readonly workspaceId: string; readonly ref: string; readonly at: string };

export interface PresenceFile {
  readonly pid: number;
  readonly dbPath: string;
  readonly client: string | null;
  readonly startedAt: string;
  readonly lastSeenAt: string;
  readonly made: readonly PresenceMade[];
}

/** The real file a path names: symlinks followed and, where the platform keeps none, the case as stored. */
export function realBookPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

/**
 * Two paths name one book: the same real file, or (where a path cannot be resolved the same way) the same device and
 * inode. `:memory:` is nobody's shared book.
 */
export function sameBook(a: string, b: string): boolean {
  if (a === ':memory:' || b === ':memory:' || a === '' || b === '') return false;
  if (realBookPath(a) === realBookPath(b)) return true;
  try {
    const x = statSync(a, { bigint: true });
    const y = statSync(b, { bigint: true });
    return x.ino !== 0n && x.ino === y.ino && x.dev === y.dev;
  } catch {
    return false;
  }
}

export function agentsDirPath(supportDir: string): string {
  return join(supportDir, AGENTS_DIR);
}

/**
 * The agents directory, if it is a real directory of this user: never a symlink (the reader deletes in it), never
 * somebody else's. `create` makes it owner-only when it is missing. Null: presence files are not used.
 */
export function usableAgentsDir(supportDir: string, create: boolean): string | null {
  const dir = agentsDirPath(supportDir);
  try {
    if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (!st.isDirectory()) return null;
    if (process.platform !== 'win32') {
      const uid = process.getuid?.();
      if (uid !== undefined && st.uid !== uid) return null;
      if ((st.mode & 0o077) !== 0) {
        if (!create) return null;
        chmodSync(dir, 0o700);
      }
    }
    return dir;
  } catch {
    return null;
  }
}

/** Write this process's file. False when the directory or the file cannot be written: never a reason to fail a call. */
export function writePresenceFile(supportDir: string, file: PresenceFile): boolean {
  const dir = usableAgentsDir(supportDir, true);
  if (dir === null) return false;
  return writeOwnerOnlyFile(join(dir, `${file.pid}.json`), JSON.stringify(file));
}

/** Remove this process's file. Never throws. */
export function removePresenceFile(supportDir: string, pid: number): void {
  try {
    const dir = usableAgentsDir(supportDir, false);
    if (dir !== null) rmSync(join(dir, `${pid}.json`), { force: true });
  } catch {
    // gone already, or not ours to remove
  }
}

const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= TEXT_MAX;

function parsePresence(raw: string, pid: number): PresenceFile | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (o.pid !== pid || typeof o.dbPath !== 'string' || o.dbPath === '' || !text(o.startedAt) || !text(o.lastSeenAt)) return null;
  if (!Number.isFinite(Date.parse(o.startedAt)) || !Number.isFinite(Date.parse(o.lastSeenAt))) return null;
  if (o.client !== null && !text(o.client)) return null;
  if (!Array.isArray(o.made) || o.made.length > MADE_MAX) return null;
  const made: PresenceMade[] = [];
  for (const m of o.made as unknown[]) {
    if (m === null || typeof m !== 'object') return null;
    const e = m as Record<string, unknown>;
    if (!text(e.verb) || !text(e.workspaceId) || !text(e.ref) || !text(e.at)) return null;
    made.push({ verb: e.verb, workspaceId: e.workspaceId, ref: e.ref, at: e.at });
  }
  return { pid, dbPath: o.dbPath, client: o.client as string | null, startedAt: o.startedAt, lastSeenAt: o.lastSeenAt, made };
}

/**
 * The agents that have `ownDbPath` open right now, as their files claim: a file named `<pid>.json` whose inner pid is
 * that number, readable by its owner alone, naming this book and a living process other than this one. A file of a
 * dead process, or one nobody refreshed for a week, is removed. A file that does not parse is no file.
 */
export function readPresenceFiles(supportDir: string, ownDbPath: string, nowMs: number): PresenceFile[] {
  const dir = usableAgentsDir(supportDir, false);
  if (dir === null || ownDbPath === ':memory:' || ownDbPath === '') return [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: PresenceFile[] = [];
  for (const name of names) {
    const match = FILE_NAME.exec(name);
    if (match === null) continue;
    const pid = Number(match[1]);
    if (pid === process.pid) continue;
    const path = join(dir, name);
    let size: number;
    try {
      size = lstatSync(path).size;
    } catch {
      continue;
    }
    if (size > PRESENCE_FILE_MAX_BYTES) continue;
    const raw = readOwnerOnlyFile(path);
    if (raw === null) continue;
    const file = parsePresence(raw, pid);
    if (file === null) continue;
    const seen = Date.parse(file.lastSeenAt);
    if (!isProcessAlive(pid) || !Number.isFinite(seen) || nowMs - seen > PRESENCE_STALE_MS) {
      try {
        rmSync(path, { force: true });
      } catch {
        // another reader was faster
      }
      continue;
    }
    if (!sameBook(file.dbPath, ownDbPath)) continue;
    out.push(file);
  }
  return out;
}
