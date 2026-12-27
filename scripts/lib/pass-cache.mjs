// Resume instead of restart: the node test files that already PASSED on this exact code (owner decision, 21.12.2026).
//
// WHY. A run that dies halfway (killed as hung, stopped by a push, a signal, a red that needs one more try) used to
// start again from zero: 45 to 95 minutes on this machine for a suite of ~1450 files. A file that passed against a
// given tree has nothing left to prove on that tree.
//
// THE KEY. The git TREE of the checked-out HEAD (`git rev-parse HEAD^{tree}`), the same identity the pre-push gate's
// "a tree that already passed is not gated twice" uses, plus the Node version. A working tree with ANY uncommitted
// or untracked change has no key: nothing is recorded and nothing is skipped (correctness first; the code under test
// is then not a tree git can name). The key is checked again before every write, so a run during which someone
// edits the checkout stops recording at that point. A different tree never inherits anything.
//
// WHERE. `<git common dir>/till-gate-runs/pass-cache/<tree>.json`, so every worktree (and the background gate's fresh
// worktree) shares it. A cache file not written for 7 days is pruned.
//
// Setting: TILL_TEST_RESUME (default 1 = on, 0 = off: every file runs). The rules are pure over an injected `git`
// and a directory; `test/scripts/pass-cache.test.mjs` tests them on temp folders.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const PASS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** @param {Record<string, string | undefined>} env */
export function resumeEnabled(env) {
  return (env.TILL_TEST_RESUME ?? '1').trim() !== '0';
}

/** @param {string} commonDir the shared git dir (`git rev-parse --git-common-dir`, resolved) */
export function passCacheDir(commonDir) {
  return join(commonDir, 'till-gate-runs', 'pass-cache');
}

/**
 * @typedef {{ tree: string, node: string, root: string, dir: string }} PassKey
 * @typedef {(args: string[]) => string | null} Git  runs git in the checkout, null when it fails
 */

/**
 * The key of the code under test, or why there is none.
 * @param {Git} git
 * @param {string} node the Node version (`process.version`)
 * @returns {{ key: PassKey } | { key: null, reason: string }}
 */
export function currentKey(git, node) {
  const root = git(['rev-parse', '--show-toplevel']);
  const common = git(['rev-parse', '--git-common-dir']);
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  if (!root || !common || !tree || !/^[0-9a-f]{40,64}$/.test(tree)) return { key: null, reason: 'not a git checkout with a HEAD' };
  const status = git(['status', '--porcelain']);
  if (status === null) return { key: null, reason: 'git status failed' };
  if (status !== '') return { key: null, reason: 'the working tree has uncommitted or untracked changes' };
  return { key: { tree, node, root, dir: passCacheDir(resolve(root, common)) } };
}

/** True when `git` still describes the same key (same tree, still clean). @param {Git} git @param {PassKey} key */
export function keyStillHolds(git, key) {
  const now = currentKey(git, key.node);
  return now.key !== null && now.key.tree === key.tree && now.key.root === key.root;
}

/**
 * The repository-relative name of a test file, or null for a file outside the checkout (a test's own fixture in a
 * temp folder is never recorded).
 * @param {string} root @param {string} file as given to the runner (relative to the cwd, or absolute)
 */
export function repoName(root, file) {
  const rel = relative(root, resolve(file));
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  return rel.split(sep).join('/');
}

/** @param {PassKey} key */
function fileOf(key) {
  return join(key.dir, `${key.tree}.json`);
}

/**
 * @param {PassKey} key
 * @returns {Map<string, string>} repo-relative file name -> when it passed (ISO time); empty for another Node version
 */
export function readPassed(key) {
  const path = fileOf(key);
  if (!existsSync(path)) return new Map();
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (data?.tree !== key.tree || data?.node !== key.node || typeof data.passed !== 'object' || data.passed === null) return new Map();
    return new Map(Object.entries(data.passed).filter(([, at]) => typeof at === 'string'));
  } catch {
    return new Map();
  }
}

/**
 * Add passed files to the key's record. Read, merge, write to a temp name and rename, so a parallel run on the same
 * tree loses nothing it wrote and a reader never sees half a file.
 * @param {PassKey} key @param {string[]} names repo-relative file names @param {Date} [at]
 */
export function recordPassed(key, names, at = new Date()) {
  if (names.length === 0) return;
  mkdirSync(key.dir, { recursive: true });
  const passed = Object.fromEntries(readPassed(key));
  for (const name of names) passed[name] = at.toISOString();
  const path = fileOf(key);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ tree: key.tree, node: key.node, passed }, null, 1)}\n`);
  renameSync(tmp, path);
}

/**
 * Remove cache files not written for `maxAgeMs`. Never throws.
 * @param {string} dir @param {number} [now] @param {number} [maxAgeMs]
 * @returns {number} how many were removed
 */
export function prunePassCache(dir, now = Date.now(), maxAgeMs = PASS_CACHE_MAX_AGE_MS) {
  let removed = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json') && !name.endsWith('.tmp')) continue;
      const path = join(dir, name);
      try {
        if (now - statSync(path).mtimeMs > maxAgeMs) {
          rmSync(path, { force: true });
          removed += 1;
        }
      } catch {
        /* gone meanwhile */
      }
    }
  } catch {
    /* no cache dir yet */
  }
  return removed;
}
