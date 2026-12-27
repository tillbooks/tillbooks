/**
 * O01 §2e: THE PROOF OF A NEW BUILD ON A COPY OF THE BOOK, before the new build may meet the book itself. Asked twice:
 * while the old TILL still runs (`repairInstaller.ts`), and again at the switch on a copy of the final backup
 * (`api/up-guard.ts`). The new build's own `prove` command opens the copy (`api/repair-install-host.ts`).
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** The script of a package folder that answers `prove` (`api/repair-install-host.ts`). */
export const REPAIR_HELPER = ['dist', 'api', 'repair-install-host.js'] as const;

/** The version and the book format a package folder declares in its own `package.json`, or null when unreadable. */
export function readPackageFacts(dir: string): { name: string | null; version: string; bookGeneration: number | null } | null {
  try {
    const doc = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown; till?: { bookGeneration?: unknown } } | null;
    if (doc === null || typeof doc.version !== 'string' || doc.version.length === 0) return null;
    const generation = doc.till?.bookGeneration;
    return { name: typeof doc.name === 'string' ? doc.name : null, version: doc.version, bookGeneration: typeof generation === 'number' && Number.isInteger(generation) ? generation : null };
  } catch {
    return null;
  }
}

/** What the proof touches outside itself. The suites pass fakes; `realProofIo` is the real thing, built-ins only. */
export interface ProofIo {
  /** The SHA-256 of a file, or null when it cannot be read. */
  sha256(file: string): string | null;
  /** Let the build in the package folder `dir` open the copy with its ordinary open, and say what it answered. */
  open(dir: string, scratch: string): Promise<{ version: string; entries: number } | null>;
  /** Throw the working copy away (with what SQLite left beside it). */
  remove(scratch: string): void;
}

/**
 * THE PROOF OF A NEW BUILD ON A COPY OF THE BOOK, never on the book. The build in `dir` opens the working copy
 * `scratch` the way it opens any book (its schema build included) and answers with its version and the number of
 * journal entries it read. Then the copy is read again: if one byte of it changed, the build had something to build
 * or to migrate, so it is NOT a repair of the same book format, and it must never be started on the real book. The
 * working copy is thrown away whatever the answer.
 *
 * (A copy in WAL mode that an up-to-date build opens and closes is byte for byte what it was: the open's schema pass
 * is a transaction of no-ops. `test/releases/repair-host.test.mjs` holds that with the real store.)
 */
export async function proveOnCopy(input: { dir: string; scratch: string; version: string; entries: number }, io: ProofIo): Promise<{ ok: true } | { ok: false; reason: string }> {
  const no = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });
  try {
    const before = io.sha256(input.scratch);
    if (before === null) return no('copy_unreadable');
    const said = await io.open(input.dir, input.scratch).catch(() => null);
    if (said === null) return no('new_build_did_not_open_the_copy');
    if (said.version !== input.version) return no(`copy_opened_by: ${said.version}`);
    if (said.entries !== input.entries) return no(`entries_read: ${said.entries} of ${input.entries}`);
    if (io.sha256(input.scratch) !== before) return no('book_would_be_changed');
    return { ok: true };
  } catch (e) {
    return no(`proof_error: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    try {
      io.remove(input.scratch);
    } catch {
      // A working copy that stays is only disk space.
    }
  }
}

/** The environment a helper of a package folder runs with: this one's, without any hold (a copy is not held). */
function helperEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.TILL_HOLD_FILE;
  delete env.TILL_HELD_BY;
  return env;
}

/** Run `node <dir>/dist/api/repair-install-host.js <args>` and hand back the one JSON line it printed, or null. */
export function runHelper(dir: string, args: readonly string[], logFile: string, limitMs: number, start: typeof spawn = spawn, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    // A log that cannot be opened (a full disk) is no reason to say no.
    let log: number | null = null;
    try {
      log = openSync(logFile, 'a');
    } catch {
      log = null;
    }
    let out = '';
    try {
      const child = start(process.execPath, [join(dir, ...REPAIR_HELPER), ...args], { stdio: ['ignore', 'pipe', log ?? 'ignore'], env: helperEnv(), timeout: limitMs, killSignal: 'SIGKILL', ...(signal === undefined ? {} : { signal }) });
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (out.length < 65536) out += chunk;
      });
      child.on('error', () => resolve(null));
      child.on('close', (code) => {
        if (code !== 0) return resolve(null);
        try {
          const said = JSON.parse(out.trim().split('\n').pop() ?? '') as unknown;
          resolve(said !== null && typeof said === 'object' ? (said as Record<string, unknown>) : null);
        } catch {
          resolve(null);
        }
      });
    } catch {
      resolve(null);
    } finally {
      if (log !== null) closeSync(log);
    }
  });
}

/** How long a helper may take: the copy of a large book, or the open of one. */
const HELPER_LIMIT_MS = 10 * 60 * 1000;

export function realProofIo(logFile: string, start: typeof spawn = spawn, signal?: AbortSignal): ProofIo {
  return {
    sha256: (file) => {
      try {
        return createHash('sha256').update(readFileSync(file)).digest('hex');
      } catch {
        return null;
      }
    },
    open: async (dir, scratch) => {
      const said = await runHelper(dir, ['prove', scratch], logFile, HELPER_LIMIT_MS, start, signal);
      return said !== null && typeof said.version === 'string' && typeof said.entries === 'number' ? { version: said.version, entries: said.entries } : null;
    },
    remove: (scratch) => {
      for (const tail of ['', '-wal', '-shm']) rmSync(`${scratch}${tail}`, { force: true });
    },
  };
}

