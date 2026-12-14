// The temp folders of a test run, and the free-space check before a full gate.
//
// Why this exists: the node tests make throwaway ledgers with `mkdtemp` under the OS temp folder
// (`$TMPDIR/till-*`) and many never remove them. On 03.11.2026 that was 35'000 folders (9.5 GB) and on
// 13.12.2026 12'201 folders (20 GB): the disk filled, a full gate died with ENOSPC inside `mkdtemp`, and
// every shell command stopped working until the folders were removed by hand. So the runner gives its
// children ONE private root as their temp folder and removes the whole root when the run ends, and the
// gate refuses to start on a disk that is nearly full instead of dying halfway.
//
// Both choices are settings (D172):
//   TILL_TEST_KEEP_TMP=1      keep the run's temp root and print its path at the end (debugging a failure).
//   TILL_GATE_MIN_FREE_GB     free space the temp volume needs before a full gate starts (default 5, 0 = off).

import { mkdtempSync, rmSync, statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const RUN_TMP_PREFIX = 'till-run-';
export const MIN_FREE_GB_DEFAULT = 5;
const GB = 1024 ** 3;

/**
 * The private temp root of one test run. The prefix is short on purpose: a unix socket path has a
 * ~104 byte limit on macOS and every test folder is made below this root.
 * @param {string} [base] where to make it, the OS temp folder unless a test passes its own
 */
export function createRunTmpRoot(base = tmpdir()) {
  return mkdtempSync(join(base, RUN_TMP_PREFIX));
}

/** The variables a child reads its temp folder from: TMPDIR on macOS and Linux, TMP and TEMP on Windows. */
export function tmpEnv(/** @type {string} */ root) {
  return { TMPDIR: root, TMP: root, TEMP: root };
}

/** @param {Record<string, string | undefined>} env */
export function keepTmp(env) {
  return env.TILL_TEST_KEEP_TMP === '1';
}

/**
 * Remove a run's temp root, or keep it when asked. Never throws: a cleanup problem must not turn a
 * green run red. Returns what happened so the caller can say it.
 * @param {string} root @param {Record<string, string | undefined>} env
 * @returns {{ kept: boolean, error?: string }}
 */
export function finishRunTmpRoot(root, env) {
  if (keepTmp(env)) return { kept: true };
  try {
    // A worker that outlived the run can still be writing: retry a few times before giving up.
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return { kept: false };
  } catch (err) {
    return { kept: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** The threshold in GB: TILL_GATE_MIN_FREE_GB when it is a number of zero or more, else the default. */
export function minFreeGb(/** @type {Record<string, string | undefined>} */ env) {
  const raw = env.TILL_GATE_MIN_FREE_GB;
  if (raw === undefined || raw.trim() === '') return MIN_FREE_GB_DEFAULT;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : MIN_FREE_GB_DEFAULT;
}

/**
 * Is there enough room on the volume that holds the temp folder? One plain sentence when not.
 * `statfs` is injectable so a test needs no full disk.
 * @param {{ dir?: string, env?: Record<string, string | undefined>, statfs?: (dir: string) => { bavail: number | bigint, bsize: number | bigint } }} [options]
 * @returns {{ ok: boolean, freeGb: number, minGb: number, dir: string, message: string }}
 */
export function checkFreeSpace(options = {}) {
  const dir = options.dir ?? tmpdir();
  const env = options.env ?? process.env;
  const statfs = options.statfs ?? statfsSync;
  const minGb = minFreeGb(env);
  let freeGb = Number.POSITIVE_INFINITY;
  try {
    const stat = statfs(dir);
    freeGb = (Number(stat.bavail) * Number(stat.bsize)) / GB;
  } catch {
    // The volume cannot be read: do not block the gate on a check that cannot run.
    return { ok: true, freeGb, minGb, dir, message: '' };
  }
  if (minGb === 0 || freeGb >= minGb) return { ok: true, freeGb, minGb, dir, message: '' };
  const shown = freeGb >= 10 ? freeGb.toFixed(0) : freeGb.toFixed(1);
  return {
    ok: false,
    freeGb,
    minGb,
    dir,
    message:
      `The disk holding the temp folder has only ${shown} GB free, less than the ${minGb} GB a full gate needs ` +
      `(TILL_GATE_MIN_FREE_GB): remove the leftover till-* folders in ${dir} and run it again.`,
  };
}
