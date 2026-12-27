#!/usr/bin/env node
/**
 * The pre-push gate (D136, 23.09.2026). Called by `.githooks/pre-push` with git's push lines on stdin.
 *
 * CI is disabled (the org hit its Actions billing cap), so this hook is the gate between a push and
 * `develop`/`staging`/`main`. It used to run the whole gate, blocking, for every push: ~6 minutes on
 * a quiet box, 20+ when parallel sessions gated at once, so a one-file markdown push once took ~22
 * minutes. The model now (rules in `scripts/lib/push-gate.mjs`, unit-tested):
 *
 *   staging / main              FULL gate, blocking (skipped when this exact tree already passed)
 *   develop, every change       FAST lane (the suites the change can reach), engine included; the FULL gate follows
 *                               AFTER the landing, once a night, in a cloud session of its own (D322, 22.12.2026)
 *   develop, docs only (D245)   FAST lane; the background run moves develop-green on without a full gate
 *                               when nothing but docs changed since the last green commit
 *   ANY branch, when the push moves the website to a new version (`PUBLISHED.version` in
 *   `web/src/data/release.mjs`): the DOWNLOAD CHECK first, blocking. That version's GitHub release (the
 *   Mac download, the agent package) must answer 200, or the start page would offer a 404 (beta.8,
 *   08.12.2026). Every branch, not only the three: a branch is merged on GitHub, where no hook runs.
 *   Rules in `scripts/lib/release-download.mjs`.
 *
 * The background gate runs in a fresh detached worktree at the pushed commit (not your working tree),
 * gates the newest develop tip that contains it, records the tree green, moves
 * `refs/till/develop-green`, and sends a macOS notification either way. The next push warns loudly
 * while develop is red: fix forward.
 *
 * Every full gate, blocking or background, and every `npm run gate`, holds ONE lock in the shared git
 * dir, so parallel sessions queue instead of slowing each other into timeouts.
 *
 * Modes:
 *   (hook)                        node scripts/pre-push-gate.mjs  < git push lines
 *   npm run gate:plan             show what pushing HEAD to develop would run (--ref, --from, --to, --run)
 *   npm run gate:status           the last background verdict and where develop-green points
 *   npm run gate:settle           take over the newest cloud receipt for develop now, without a push. Exit 0: develop-green
 *                                 moved or stands on the tip; 1 red, 2 not tested, 3 no new receipt, 4 origin not reached
 *   --with-lock <cmd...>          run a command under the gate lock (used by `npm run gate`)
 *   --record <kind>               record the HEAD tree green for <kind> (used by `postgate`)
 *   --background <sha>            the background full gate (spawned by the hook)
 *
 * Settings (environment): TILL_GATE_DEVELOP = after (default, land first) | before (an engine change waits for the full
 * gate, D136); TILL_GATE_DEVELOP_FULL = cloud (default: this machine never runs develop's long suite, it takes over the
 * nightly cloud receipt) | local (the background job runs it here after a push). TILL_GATE_DOCS_INHERIT=0 (every push gets its full gate), TILL_GATE_HEAP_MB (the
 * Node heap of a full gate in MB, default 4096, 0 = Node's own default), TILL_GATE_DOWNLOAD_CHECK (the
 * download check: `block` by default, `warn` lets the push through with a warning, `off` skips it), and
 * the test limits TILL_TEST_TIMEOUT_MS, TILL_TEST_CONCURRENCY, TILL_TEST_IDLE_MS, TILL_TEST_WALL_MS (D279: patient
 * defaults for every gate and a concurrency that follows the load, scripts/lib/test-limits.mjs; leave them unset).
 * Gate economy (21.12.2026), all on by default, see scripts/run-node-tests.mjs and scripts/gate-studio.mjs:
 * TILL_TEST_LOAD_RETRY (a file or Studio test file that failed under load runs once more, alone), TILL_TEST_RESUME
 * (node test files that passed on this exact tree are not run again), TILL_GATE_PREFLIGHT (the quick guards first).
 *
 * The temp volume (2026-12-13): a full gate refuses to start when the volume holding the temp folder has
 * less than TILL_GATE_MIN_FREE_GB free (default 5, 0 = off), and the node tests run in one private temp
 * root that `scripts/run-node-tests.mjs` removes (TILL_TEST_KEEP_TMP=1 keeps it). See scripts/lib/test-tmp.mjs.
 *
 * Cloud receipts (D308, 21.12.2026): where this hook would run the full gate (staging, main, and a develop push
 * touching the engine under TILL_GATE_DEVELOP=before), it first asks origin for `refs/till/green-tree/<pushed tree>`, the receipt `npm run gate:cloud` writes
 * after a green full gate in a Claude cloud session. A receipt for exactly the pushed tree replaces the local long
 * suite: the fast lane still runs (style, the convention suites, the suites the change can reach), and so do the
 * private-data scan and the download check. The background gate on develop treats a receipt as green and moves
 * develop-green. Settings: TILL_GATE_CLOUD_RECEIPT = accept (default) | ignore (always run the long suite here);
 * TILL_GATE_CLOUD_RECEIPT_PROMOTION = ignore (default: staging and main keep their blocking local full gate) | accept.
 * Rules: scripts/lib/cloud-receipt.mjs.
 *
 * Bypass (bootstrap, or a deliberate known-red push): git push --no-verify
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { setPriority, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { depsIntact, provideDeps } from './lib/gate-deps.mjs';
import { checkFreeSpace } from './lib/test-tmp.mjs';
import { DOWNLOAD_CHECK_SETTING, RELEASE_FILE, downloadCheckMode, siteFlip } from './lib/release-download.mjs';
import {
  branchSetting,
  formatDuration,
  isSha,
  parseReceipt,
  promotionSetting,
  provenance,
  receiptDecision,
  receiptMode,
  receiptModeSetting,
  receiptTimeoutMs,
  platformSuites,
  greenRun,
  greenSetting,
} from './lib/cloud-receipt.mjs';
import { fetchReceiptFrom, listReceipts, redBasis } from './lib/receipt-git.mjs';
import {
  DEVELOP_REF,
  PROMOTION_REFS,
  BACKGROUND_LABEL,
  backgroundVerdict,
  backgroundTestEnv,
  canInheritGreen,
  classifyPath,
  commitsWithReceipt,
  developFull,
  developGate,
  docsOnlyFromGreen,
  fastKind,
  fastPhases,
  fullGreenTrees,
  gatedByNight,
  gateHeapEnv,
  gatedUpdates,
  isZeroSha,
  lastVerdict,
  nightRefusedBy,
  parsePushLines,
  planLane,
  preemptsHolder,
  pushWarnings,
  satisfiedByCache,
  selectTests,
  stateLabel,
  stricterLane,
} from './lib/push-gate.mjs';

const SELF = fileURLToPath(import.meta.url);

// ---- The environment: no GIT_* reaches any child. ------------------------------------------------
// Inside a hook git exports GIT_DIR (and may export GIT_WORK_TREE, GIT_INDEX_FILE,
// GIT_OBJECT_DIRECTORY, GIT_ALTERNATE_OBJECT_DIRECTORIES, GIT_COMMON_DIR, GIT_PREFIX, GIT_NAMESPACE,
// GIT_CONFIG*, GIT_QUARANTINE_PATH ...). Every child of the gate (npm run gate, the web build,
// check:aeo, the background gate, and every temp repository a test creates under them) inherited
// them, so a test's `git init <tmp>` re-initialised the REAL repository as bare and its
// `git -C <tmp> config core.hooksPath ...` disabled this gate for every session (2026-09-24). So every
// GIT_* variable except the transport ones is removed from this process FIRST (the hook already did,
// this covers a stale hook), the repository is found from the working directory (git runs a hook from
// the worktree root, and the hook enters it before this script), and every git call and child gets
// the clean environment explicitly and runs from that root.
const GIT_TRANSPORT = new Set(['GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_SSH_VARIANT', 'GIT_ASKPASS', 'GIT_TERMINAL_PROMPT', 'GIT_PROXY_COMMAND', 'GIT_HTTP_USER_AGENT']);
for (const key of Object.keys(process.env)) if (key.startsWith('GIT_') && !GIT_TRANSPORT.has(key)) delete process.env[key];
const ROOT = (() => {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { env: cleanEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return process.cwd();
  }
})();
process.chdir(ROOT);

/** @param {string[]} args @param {string} [cwd] */
function git(args, cwd) {
  return execFileSync('git', args, { cwd, env: cleanEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

/** @param {string[]} args @param {string} [cwd] */
function tryGit(args, cwd) {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
}

const COMMON = resolve(git(['rev-parse', '--git-common-dir']));
const CACHE = join(COMMON, 'till-gate-green');
const LOCK = join(COMMON, 'till-gate.lock');
const STATUS = join(COMMON, 'till-gate-status.json');
const RUNS = join(COMMON, 'till-gate-runs');
/** D279: written by a push that stops the background gate; holds the pid it stopped. */
const PREEMPT = join(COMMON, 'till-gate-preempt');
const GREEN_REF = 'refs/till/develop-green';
const CACHE_KEEP = 200;
/**
 * The main checkout (the directory that holds the common git dir), or null for a bare repository. The
 * background gate runs from here and links node_modules from here, never from the pushing checkout: a
 * linked worktree is often removed right after its push, which on 30.09.2026 pulled node_modules out
 * from under a running gate.
 */
const MAIN = existsSync(join(dirname(COMMON), '.git')) ? dirname(COMMON) : null;

/** @param {number} ms */
function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** @param {string} sha */
function treeOf(sha) {
  return git(['rev-parse', `${sha}^{tree}`]);
}

/** @param {string} sha */
function subjectOf(sha) {
  return tryGit(['log', '-1', '--format=%h %s', sha]) ?? sha.slice(0, 10);
}

// ---- Cloud receipts (D308): a green full gate run in a cloud session, keyed by tree. -------------

/**
 * `git` for `./lib/receipt-git.mjs`: the hook's clean environment, an optional time limit (critic L3: a call that runs
 * out is killed and reads as a failure), stdin when given.
 * @type {import('./lib/receipt-git.mjs').GitRun}
 */
function gitRun(args, opts = {}) {
  const r = spawnSync('git', args, {
    env: { ...cleanEnv(), ...(opts.env ?? {}) },
    encoding: 'utf8',
    input: opts.input,
    // The history of a full clone passes Node's default of 1 MiB (critic r2 of the second run, S1).
    maxBuffer: 64 * 1024 * 1024,
    stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    ...(opts.timeout ? { timeout: opts.timeout, killSignal: 'SIGKILL' } : {}),
  });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/**
 * The receipt origin holds for `tree`: the tag `refs/till/green-tree/<tree>`, else, where
 * TILL_GATE_CLOUD_RECEIPT_BRANCH says `accept` (default for develop, not for a promotion), the receipt branch
 * `claude/green-tree/<tree>` a cloud session may push. Nulls when there is none.
 * @param {string} tree @param {boolean} [promotion]
 */
function fetchReceipt(tree, promotion = false) {
  return fetchReceiptFrom(gitRun, tree, { timeoutMs: receiptTimeoutMs(process.env).value, branches: branchSetting(process.env, promotion).value === 'accept' });
}

/**
 * Whether a cloud receipt stands in for the long suite on `tree`. Asks origin only when the settings could accept one.
 * @param {string} tree @param {boolean} [promotion] the push goes to staging or main
 */
function cloudDecision(tree, promotion = false) {
  const asks = receiptMode(process.env) === 'accept' && (!promotion || promotionSetting(process.env).value === 'accept');
  const found = asks ? fetchReceipt(tree, promotion) : { receipt: null, taggedTree: null, tagger: null, carrier: /** @type {const} */ ('tag'), branchProblem: null };
  return receiptDecision({ env: process.env, pushedTree: tree, promotion, localPlatform: process.platform, ...found });
}

// ---- The green cache: one line per (tree, kind) that passed. -------------------------------------

/** @param {string} tree */
function greenKinds(tree) {
  /** @type {Set<string>} */
  const kinds = new Set();
  if (!existsSync(CACHE)) return kinds;
  for (const line of readFileSync(CACHE, 'utf8').split('\n')) {
    const [t, kind] = line.split(' ');
    if (t === tree && kind) kinds.add(kind);
  }
  return kinds;
}

/** @param {string} tree @param {string} kind */
function recordTree(tree, kind) {
  appendFileSync(CACHE, `${tree} ${kind} ${new Date().toISOString()}\n`);
  const lines = readFileSync(CACHE, 'utf8').split('\n').filter(Boolean);
  if (lines.length > CACHE_KEEP) writeFileSync(CACHE, `${lines.slice(-CACHE_KEEP).join('\n')}\n`);
}

/** True when the working tree IS the commit under test: HEAD is `sha`, nothing uncommitted or untracked. */
/** @param {string} sha */
function workingTreeIs(sha) {
  return tryGit(['rev-parse', 'HEAD']) === sha && git(['status', '--porcelain']) === '';
}

/** @param {string} sha @param {string} kind */
function record(sha, kind) {
  if (!workingTreeIs(sha)) return false;
  recordTree(treeOf(sha), kind);
  return true;
}

// ---- The gate lock: one full gate at a time per repository, across every worktree and session. ---

/** @param {number} pid */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM';
  }
}

let holdingLock = false;

/** @param {string} label */
/** @param {string} label @param {boolean} [preempt] D279: stop a background gate that holds the lock */
function acquireLock(label, preempt = false) {
  let announced = false;
  let stopped = 0;
  for (;;) {
    try {
      mkdirSync(LOCK);
      writeFileSync(join(LOCK, 'owner'), JSON.stringify({ pid: process.pid, label, at: new Date().toISOString() }));
      holdingLock = true;
      rmSync(PREEMPT, { force: true });
      return;
    } catch {
      /** @type {{ pid?: number, label?: string, at?: string }} */
      let owner = {};
      try {
        owner = JSON.parse(readFileSync(join(LOCK, 'owner'), 'utf8'));
      } catch {
        // Just created, owner not written yet: give it a moment. Older than 30s: abandoned.
        const age = existsSync(LOCK) ? Date.now() - statSync(LOCK).mtimeMs : 0;
        if (age > 30_000) rmSync(LOCK, { recursive: true, force: true });
        sleep(1000);
        continue;
      }
      if (!owner.pid || !alive(owner.pid)) {
        rmSync(LOCK, { recursive: true, force: true });
        continue;
      }
      if (stopped !== owner.pid && preemptsHolder(owner, preempt, process.env)) {
        console.log(`gate: stopping the background gate (pid ${owner.pid}): this push queues a newer one (D279)`);
        stopGroup(owner.pid);
        stopped = owner.pid;
      }
      if (!announced) {
        console.log(`gate: waiting for the gate lock (${owner.label ?? 'a gate'}, pid ${owner.pid}, since ${owner.at ?? '?'})`);
        announced = true;
      }
      sleep(stopped ? 1000 : 5000);
    }
  }
}

/**
 * D279: stop a background gate and everything it started. It is a process-group leader (spawned detached), so the
 * signal reaches its npm, tsc, vitest and node test children; it then finds the marker, records "not tested" and
 * removes its checkout.
 * @param {number} pid
 */
function stopGroup(pid) {
  writeFileSync(PREEMPT, String(pid));
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
}

/** D279: true when a push stopped THIS process (the background gate), so a failed phase is not a verdict. */
function preempted() {
  try {
    return readFileSync(PREEMPT, 'utf8').trim() === String(process.pid);
  } catch {
    return false;
  }
}

function releaseLock() {
  if (!holdingLock) return;
  holdingLock = false;
  rmSync(LOCK, { recursive: true, force: true });
}

process.on('exit', releaseLock);
for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) {
  process.on(signal, () => {
    releaseLock();
    process.exit(130);
  });
}

/**
 * Run `fn` under the lock. Reentrant through TILL_GATE_LOCK_HELD, which is set for every child.
 * @template T @param {string} label @param {() => T} fn @param {boolean} [preempt] see `preemptsHolder` @returns {T}
 */
function withLock(label, fn, preempt = false) {
  if (process.env.TILL_GATE_LOCK_HELD === '1') return fn();
  acquireLock(label, preempt);
  process.env.TILL_GATE_LOCK_HELD = '1';
  try {
    return fn();
  } finally {
    delete process.env.TILL_GATE_LOCK_HELD;
    releaseLock();
  }
}

// ---- Status and notification. ---------------------------------------------------------------------

/** @returns {import('./lib/push-gate.mjs').GateStatus} */
function readStatus() {
  try {
    return JSON.parse(readFileSync(STATUS, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * A green or red status is itself the last tested verdict; any other state carries the previous one
 * along, so `running`, `skipped` or `untested` never hide a red develop.
 * @param {Record<string, string>} status
 */
function writeStatus(status) {
  const tested = status.state === 'green' || status.state === 'red';
  const verdict = tested ? undefined : lastVerdict(readStatus());
  writeFileSync(STATUS, `${JSON.stringify({ ...status, at: new Date().toISOString(), ...(verdict ? { verdict } : {}) }, null, 2)}\n`);
}

/** @param {string} title @param {string} message */
function notify(title, message) {
  spawnSync('osascript', ['-e', `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)}`], {
    stdio: 'ignore',
  });
}

function warnIfDevelopRed() {
  for (const line of pushWarnings(readStatus())) console.log(line);
}

// ---- Change sets and phases. ------------------------------------------------------------------------

/**
 * The paths a push changes, or null when they cannot be computed (then the lane is `full`).
 * @param {{ localSha: string, remoteSha: string, remoteRef?: string }} update
 */
function changedPaths(update) {
  let base = update.remoteSha;
  // A staging or main that origin does not have: compared with develop, develop's own ungated tip would change nothing
  // and run no lane at all (critic r1 of D322, L4).
  if (isZeroSha(base) && update.remoteRef && PROMOTION_REFS.includes(update.remoteRef)) return null;
  if (isZeroSha(base)) base = tryGit(['merge-base', update.localSha, 'origin/develop']) ?? '';
  if (!base || tryGit(['cat-file', '-e', `${base}^{commit}`]) === null) return null;
  const out = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', base, update.localSha], {
    env: cleanEnv(),
    encoding: 'utf8',
  });
  return out.split('\0').filter(Boolean);
}

/**
 * D279: a push to develop whose tree differs from a tree that passed the full gate in docs alone, or null.
 * @param {string} tip
 */
function docsDeltaFromGreen(tip) {
  if (!existsSync(CACHE)) return null;
  const tipTree = treeOf(tip);
  const deltas = fullGreenTrees(readFileSync(CACHE, 'utf8')).map((tree) => {
    const out = tryGit(['diff', '--name-only', '--no-renames', tree, tipTree]);
    return { tree, paths: out === null ? null : out.split('\n').filter(Boolean) };
  });
  return docsOnlyFromGreen(deltas, process.env);
}

/**
 * test/*.test.mjs plus test/<dir>/*.test.mjs, the same set `scripts/run-node-tests.mjs` runs, as paths relative to `base`.
 * @param {string} [base] the checkout (default: the working directory)
 */
function allNodeTests(base = '.') {
  /** @type {string[]} */
  const files = [];
  for (const entry of readdirSync(join(base, 'test'), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.test.mjs')) files.push(`test/${entry.name}`);
    else if (entry.isDirectory()) {
      for (const name of readdirSync(join(base, 'test', entry.name))) {
        if (name.endsWith('.test.mjs')) files.push(`test/${entry.name}/${name}`);
      }
    }
  }
  return files.sort();
}

/**
 * @param {string} label @param {string} cmd @param {string[]} args
 * @param {{ cwd?: string, env?: Record<string, string> }} [options]
 */
function phase(label, cmd, args, options = {}) {
  const started = Date.now();
  console.log(`pre-push: ${label} ...`);
  // The fast lane's phases get the gate heap too (TILL_GATE_HEAP_MB): on 12.12.2026 the Studio type check of a
  // develop push died at Node's default heap on an 8 GB machine, the same death the full gate had on 08.12.
  const result = spawnSync(cmd, args, {
    cwd: options.cwd ? resolve(ROOT, options.cwd) : ROOT,
    stdio: 'inherit',
    env: { ...cleanEnv(), ...gateHeapEnv(process.env), ...options.env },
  });
  const secs = Math.round((Date.now() - started) / 1000);
  if (result.status !== 0) {
    console.error(`pre-push: ${label} FAILED after ${secs}s`);
    return false;
  }
  console.log(`pre-push: ${label} ok (${secs}s)`);
  return true;
}

/**
 * `phase`, but with the output captured as well as printed (to the log), so the caller can read what
 * failed: the background gate classifies an `npm ci` failure by npm's error code (critic LD-1).
 * @param {string} label @param {string} cmd @param {string[]} args @param {{ cwd?: string }} [options]
 * @returns {{ ok: boolean, output: string }}
 */
function phaseCaptured(label, cmd, args, options = {}) {
  const started = Date.now();
  console.log(`pre-push: ${label} ...`);
  const result = spawnSync(cmd, args, {
    cwd: options.cwd ? resolve(ROOT, options.cwd) : ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: cleanEnv(),
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  const secs = Math.round((Date.now() - started) / 1000);
  if (result.status !== 0) {
    console.error(`pre-push: ${label} FAILED after ${secs}s`);
    return { ok: false, output };
  }
  console.log(`pre-push: ${label} ok (${secs}s)`);
  return { ok: true, output };
}

/**
 * The download check (rules: `scripts/lib/release-download.mjs`). When a push moves the version the
 * website links, that version's GitHub release must answer 200 before the push goes out. It runs
 * before the lanes and whatever the cache says: a tree that passed yesterday proves nothing about a
 * release that may not exist today. It judges every pushed branch, not only develop, staging and main:
 * a feature branch that carries the move reaches develop through a merge on GitHub, where no hook
 * runs, so the push of that branch is the last local step. Setting: TILL_GATE_DOWNLOAD_CHECK = block
 * (default) | warn | off.
 * @param {ReturnType<typeof parsePushLines>} updates every pushed ref that is not a deletion
 * @param {boolean} runIt false = `gate:plan` without --run: say what would be checked, check nothing
 * @returns {boolean} false = the push is blocked
 */
function downloadFlipOk(updates, runIt) {
  const mode = downloadCheckMode(process.env);
  if (mode === 'off') return true;
  /** @type {Set<string>} */
  const versions = new Set();
  let unreadable = false;
  for (const update of updates) {
    let base = update.remoteSha;
    if (isZeroSha(base)) base = tryGit(['merge-base', update.localSha, 'origin/develop']) ?? '';
    const before = base ? tryGit(['show', `${base}:${RELEASE_FILE}`]) : null;
    const flip = siteFlip(before, tryGit(['show', `${update.localSha}:${RELEASE_FILE}`]));
    if (flip.kind === 'flip') versions.add(flip.version);
    if (flip.kind === 'unreadable') unreadable = true;
  }
  const override = `set ${DOWNLOAD_CHECK_SETTING}=warn (or off) for this push to override`;
  /** @param {string} what */
  const refuse = (what) => {
    if (mode === 'warn') {
      console.log(`pre-push: WARNING ${what} (${DOWNLOAD_CHECK_SETTING}=warn: the push goes on)`);
      return true;
    }
    console.error(`pre-push: ${what} - push blocked.`);
    console.error(`pre-push: finish the GitHub release first (node ops/release.mjs plan), or ${override}.`);
    return false;
  };
  if (unreadable && !refuse(`${RELEASE_FILE} changed and PUBLISHED.version cannot be read from it, so the download cannot be checked`)) return false;
  for (const version of versions) {
    if (!runIt) {
      console.log(`pre-push: would run first (blocking): the download check, the website moves to ${version}`);
      continue;
    }
    const ok = phase(`download check (the website moves to ${version})`, 'node', ['scripts/check-release-download.mjs', version]);
    if (!ok && !refuse(`the website would link a download that does not answer 200 (${version})`)) return false;
  }
  return true;
}

/** The fast lane: what a change to develop can break directly. */
/** @param {string[]} paths @param {string} tip */
function runFast(paths, tip) {
  const plan = fastPhases(paths);
  if (!phase('check:style', 'npm', ['run', 'check:style'])) return false;
  if (plan.appTypecheck && !phase('Studio typecheck', 'npx', ['tsc', '-b'], { cwd: 'app' })) return false;
  // TILL_STUDIO_WORKERS (default 4): fewer Studio workers on a loaded 8 GB box, where four flake after the node run.
  const workers = `--maxWorkers=${process.env.TILL_STUDIO_WORKERS ?? '4'}`;
  const vitest = ['vitest', 'run', workers];
  if (plan.appAll) {
    if (!phase('Studio tests (all: a non-source Studio file changed)', 'npx', vitest, { cwd: 'app' })) return false;
  } else {
    const related = plan.appTests.filter((file) => existsSync(join('app', file)));
    const args = ['vitest', 'related', '--run', '--passWithNoTests', workers, ...related];
    if (related.length > 0 && !phase(`Studio tests related to ${related.length} changed file(s)`, 'npx', args, { cwd: 'app' })) {
      return false;
    }
  }
  if (plan.node) {
    const suites = selectTests(paths, allNodeTests(), (file) => readFileSync(file, 'utf8')).filter((f) => existsSync(f));
    if (!phase('dist build', 'npm', ['run', 'build'])) return false;
    const env = { TILL_SUPPORT_DIR: resolve('.tmp-support') };
    if (!phase(`node suites (${suites.length} this change can reach)`, 'node', ['scripts/run-node-tests.mjs', ...suites], { env })) {
      return false;
    }
  }
  if (plan.web) {
    if (!phase('web build', 'npm', ['run', 'build', '--prefix', 'web'])) return false;
    if (!phase('check:aeo', 'npm', ['run', 'check:aeo', '--prefix', 'web'])) return false;
  }
  record(tip, fastKind(paths));
  return true;
}

/** The full gate, blocking, under the lock. Exactly the gate this hook always ran. */
/** @param {Set<string>} kinds @param {string} tip */
function runFull(kinds, tip, preempt = false) {
  // Refuse a nearly full disk BEFORE queueing for the lock: behind another session's gate the wait is tens of minutes.
  const space = checkFreeSpace();
  if (!space.ok) {
    console.error(`pre-push: ${space.message}`);
    return false;
  }
  return withLock('full gate (push)', () => {
    // `npm run gate` records `gate` itself through `postgate`.
    // The blocking gate gets the same patient test limits as the background one (D245): under parallel sessions a
    // 120 s default timed out healthy suites and restarted 40-minute pushes (23.11.2026, Artikel U1, Verkauf S3a).
    if (!kinds.has('gate') && !phase('npm run gate', 'npm', ['run', 'gate'], { env: backgroundTestEnv(process.env) })) return false;
    if (!kinds.has('web')) {
      if (!phase('web build', 'npm', ['run', 'build', '--prefix', 'web'])) return false;
      if (!phase('check:aeo', 'npm', ['run', 'check:aeo', '--prefix', 'web'])) return false;
      record(tip, 'web');
    }
    return true;
  }, preempt);
}

/**
 * D308 (critic M1): the platform-conditional node suites of the checkout at `base`, run there with a fresh dist build.
 * They fill what a receipt from another platform could not prove (TILL_GATE_CLOUD_RECEIPT_PLATFORM=fill).
 * @param {string} base @param {Record<string, string>} [env] @param {boolean} [built] the dist build already ran
 */
function runPlatformSuites(base, env = {}, built = false) {
  const suites = platformSuites(allNodeTests(base), (file) => readFileSync(join(base, file), 'utf8'));
  if (!built && !phase('dist build', 'npm', ['run', 'build'], { cwd: base, env })) return false;
  const testEnv = { ...env, TILL_SUPPORT_DIR: resolve(base, '.tmp-support') };
  return phase(`platform suites (${suites.length}, the receipt ran on another platform)`, 'node', ['scripts/run-node-tests.mjs', ...suites], {
    cwd: base,
    env: testEnv,
  });
}

/**
 * D308: a cloud receipt covers the long suite of this exact tree. What still runs here: the fast lane over the change,
 * the platform-conditional suites when the receipt ran on another platform, and the website build when the receipt
 * does not cover it and the fast lane did not already build it.
 * @param {string[]} paths @param {string} tip @param {{ runWeb: boolean, fillPlatform: boolean }} receipt
 */
function runWithReceipt(paths, tip, { runWeb, fillPlatform }) {
  if (!runFast(paths, tip)) return false;
  if (fillPlatform && !runPlatformSuites(ROOT, {}, fastPhases(paths).node)) return false;
  if (runWeb && !fastPhases(paths).web) {
    if (!phase('web build', 'npm', ['run', 'build', '--prefix', 'web'])) return false;
    if (!phase('check:aeo', 'npm', ['run', 'check:aeo', '--prefix', 'web'])) return false;
  }
  return true;
}

// ---- The background full gate. ------------------------------------------------------------------

/** Environment for a child that must see the worktree it runs in, not the hook's git dir. */
function cleanEnv() {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if ((!key.startsWith('GIT_') || GIT_TRANSPORT.has(key)) && value !== undefined) env[key] = value;
  }
  return env;
}

/** @param {string} sha */
function queueBackground(sha) {
  mkdirSync(RUNS, { recursive: true });
  const log = join(RUNS, `${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}-${sha.slice(0, 10)}.log`);
  const fd = openSync(log, 'a');
  const child = spawn(process.execPath, [SELF, '--background', sha], {
    detached: true,
    stdio: ['ignore', fd, fd],
    // Not the pushing checkout: a linked worktree may be removed while the background gate runs.
    cwd: MAIN ?? process.cwd(),
    env: { ...cleanEnv(), TILL_GATE_LOG: log },
  });
  child.unref();
  console.log(
    gatedByNight(process.env, process.platform)
      ? 'pre-push: the full gate runs tonight in the cloud (D322); in the background, only a receipt it already left is taken over.'
      : 'pre-push: the full gate now runs in the BACKGROUND; you get a notification when it is done.',
  );
  console.log(`pre-push: npm run gate:status   (log: ${log})`);
}

/**
 * Moves develop-green. A write that fails throws: the run then reads "not tested", never green (critic r2, N3).
 * @param {string} sha
 */
function moveGreen(sha) {
  const r = gitRun(['update-ref', GREEN_REF, sha]);
  if (r.status !== 0) throw new Error(`develop-green could not be moved: ${r.stderr.trim().split('\n')[0]}`);
}

/**
 * Critic r1 of D322, L2, and r2, N1: develop-green moved to `sha` without a new test here, but a newer commit that was
 * tested red stays the warning of the next push. True when it did.
 * @param {string} sha @param {string} text
 */
function keepsNewerRed(sha, text) {
  const last = lastVerdict(readStatus());
  const within = (/** @type {string} */ older, /** @type {string} */ newer) => tryGit(['merge-base', '--is-ancestor', older, newer]) !== null;
  if (last?.state !== 'red' || !last.sha || within(last.sha, sha) || !within(last.sha, 'origin/develop')) return false;
  const reason = `${text}; develop-green moved, the newer commit ${last.sha.slice(0, 9)} is still red`;
  writeStatus({ state: 'skipped', sha, subject: subjectOf(sha), log: process.env.TILL_GATE_LOG ?? '', reason });
  console.log(`background gate: ${reason}`);
  return true;
}

/** @param {string} sha */
function markGreen(sha) {
  moveGreen(sha);
  writeStatus({ state: 'green', sha, subject: subjectOf(sha), log: process.env.TILL_GATE_LOG ?? '' });
  notify('TILL gate: develop is green', subjectOf(sha));
}

/** @param {string} sha @param {string} [reason] what failed, when it is not the gate itself */
function markRed(sha, reason) {
  const log = process.env.TILL_GATE_LOG ?? '';
  writeStatus({ state: 'red', sha, subject: subjectOf(sha), log, ...(reason ? { reason } : {}) });
  notify('TILL gate: develop is RED', `${subjectOf(sha)}. ${reason ? `${reason}. ` : ''}Fix forward. Log: ${log}`);
}

/**
 * D308: develop-green moves to `sha` on a cloud receipt (plus whatever the receipt did not cover, run here). No tree is
 * recorded green in the local cache.
 * @param {string} sha @param {string} text the decision's text
 */
function markGreenByReceipt(sha, text) {
  moveGreen(sha);
  if (keepsNewerRed(sha, `${text} (D308)`)) return;
  writeStatus({ state: 'green', sha, subject: subjectOf(sha), log: process.env.TILL_GATE_LOG ?? '', reason: `${text} (D308)` });
  notify('TILL gate: develop is green (cloud receipt)', subjectOf(sha));
}

/**
 * D245: develop-green moves to `sha` because only docs changed since `from`. No tree is recorded green
 * (promotions keep their full gate) and no notification is sent: nothing new was tested.
 * @param {string} sha @param {string} from @param {number} count
 */
function inheritGreen(sha, from, count) {
  moveGreen(sha);
  const reason = `docs only since ${from.slice(0, 9)} (${count} file(s)): green inherited, no full gate (D245, D279)`;
  if (keepsNewerRed(sha, reason)) return;
  writeStatus({ state: 'green', sha, subject: subjectOf(sha), log: process.env.TILL_GATE_LOG ?? '', reason });
  console.log(`background gate: ${reason}. TILL_GATE_DOCS_INHERIT=0 turns this off.`);
}

/**
 * The run tested nothing (its dependencies could not be provided, or vanished while it ran). Not red,
 * and develop-green stays where it is.
 * @param {string} sha @param {string} reason
 */
function markUntested(sha, reason) {
  const log = process.env.TILL_GATE_LOG ?? '';
  writeStatus({ state: 'untested', sha, subject: subjectOf(sha), log, reason });
  console.error(`background gate: ${stateLabel('untested')}: ${reason}`);
  notify(`TILL gate: develop ${stateLabel('untested')}`, `${subjectOf(sha)}. ${reason}. Log: ${log}`);
}

/** D279: a blocking push stopped this background run. Not tested, never red; the push queues a newer run. */
/** @param {string} sha */
function stopByPush(sha) {
  rmSync(PREEMPT, { force: true });
  markUntested(sha, 'stopped for a blocking push to develop, which queues a newer background run (D279)');
  return 2;
}

/**
 * D322: the newest commit develop contains whose tree has a receipt this machine accepts. While develop-green is an
 * ancestor of the tip, only commits that CONTAIN develop-green are asked (`--ancestry-path`): a train that merged develop
 * into itself makes the branch the first-parent line, and following that line moved develop-green sideways to a version
 * without work it already covered (critic r1, H1), or past the night's own commit (M1).
 * @param {string | null} green @param {string} tip
 * @returns {{ sha: string, tree: string, cloud: ReturnType<typeof cloudDecision> } | null | 'offline'}
 */
function nightlyReceipt(green, tip) {
  const receipts = listReceipts(gitRun, receiptTimeoutMs(process.env).value);
  if (receipts === null) return 'offline';
  if (receipts.length === 0) return null;
  const contained = green && tryGit(['merge-base', '--is-ancestor', green, tip]) !== null;
  const range = contained ? ['--topo-order', `--ancestry-path=${green}`, `${green}..${tip}`] : ['--first-parent', tip];
  const log = tryGit(['log', '--max-count=300', '--format=%H %T', ...range]) ?? '';
  const commits = log.split('\n').filter(Boolean).map((l) => ({ sha: l.slice(0, 40), tree: l.slice(41) }));
  for (const c of commitsWithReceipt(commits, receipts, branchSetting(process.env).value === 'accept')) {
    const cloud = cloudDecision(c.tree);
    if (cloud.accept) return { ...c, cloud };
    console.log(`background gate: ${c.sha.slice(0, 9)}: ${cloud.text}`);
  }
  return null;
}

/** What `gate:settle` exits with: 0 develop-green moved or stands on the tip, 1 red, 2 not tested, then these. */
const SETTLE_NOTHING = 3;
const SETTLE_OFFLINE = 4;

/** @param {string} sha */
function background(sha) {
  // D279: nobody waits on this run, so it yields the CPU to the work people do wait on (their pushes, their builds).
  // Every process it starts inherits the lower priority.
  try {
    setPriority(10);
  } catch {
    /* not permitted here: run at normal priority */
  }
  // The hook runs before git sends anything: wait until the push has landed on origin/develop.
  let landed = false;
  for (let i = 0; i < 60 && !landed; i += 1) {
    tryGit(['fetch', '-q', 'origin', 'develop']);
    const tip = tryGit(['rev-parse', 'origin/develop']);
    landed = tip !== null && tryGit(['merge-base', '--is-ancestor', sha, tip]) !== null;
    if (!landed) sleep(5000);
  }
  if (!landed) {
    writeStatus({ state: 'skipped', sha, subject: subjectOf(sha), reason: 'the push never landed on origin/develop' });
    return 0;
  }
  return withLock(BACKGROUND_LABEL, () => {
    // Coalesce: while this waited for the lock, later pushes may have landed. Gate the newest tip.
    tryGit(['fetch', '-q', 'origin', 'develop']);
    let target = tryGit(['rev-parse', 'origin/develop']) ?? sha;
    // D245: only docs changed since the last green commit, each push of them passed the fast lane.
    const green = tryGit(['rev-parse', '--verify', '-q', GREEN_REF]);
    const byNight = gatedByNight(process.env, process.platform);
    if (byNight && green === target) {
      const last = lastVerdict(readStatus());
      if (last?.state === 'red' && last.sha === target) {
        console.log('background gate: develop-green stands on the tip of develop, but that commit was tested red here afterwards');
        return 1;
      }
      console.log('background gate: develop-green already stands on the tip of develop, nothing to do');
      return 0;
    }
    if (green && green !== target && tryGit(['merge-base', '--is-ancestor', green, target]) !== null) {
      const since = changedPaths({ localSha: target, remoteSha: green });
      if (canInheritGreen(since, process.env)) {
        inheritGreen(target, green, since?.length ?? 0);
        return 0;
      }
    }
    let tree = treeOf(target);
    if (satisfiedByCache('full', greenKinds(tree))) {
      markGreen(target);
      return 0;
    }
    // D308: a cloud gate passed on exactly this tree. What it does not cover (the website, the platform suites of a
    // receipt from another platform) runs in the fresh checkout below instead of the full gate.
    let cloud = cloudDecision(tree);
    // D322: the nightly receipt is for last night's tip, and pushes have moved on since: develop-green moves to that commit.
    let offline = false;
    if (byNight && !cloud.accept) {
      const night = nightlyReceipt(green, target);
      if (night === 'offline') offline = true;
      else if (night) ({ sha: target, tree, cloud } = night);
    }
    for (const w of cloud.warnings) console.log(`background gate: WARNING ${w}`);
    console.log(`background gate: ${cloud.text}`);
    // Critic r2 L-a: develop-green (which the Nomadik upgrade trusts) always carries a local run under
    // TILL_GATE_CLOUD_RECEIPT_GREEN=fill (default): the platform suites run here whatever platform the receipt claims.
    const greenMode = greenSetting(process.env);
    if (greenMode.warning) console.log(`background gate: WARNING ${greenMode.warning}`);
    const receiptRun = cloud.accept ? greenRun(cloud, process.env) : null;
    if (receiptRun && !receiptRun.runWeb && !receiptRun.fillPlatform) {
      markGreenByReceipt(target, cloud.text);
      return 0;
    }
    // D279: the tip differs from a tree that passed the full gate in docs alone (each of those pushes passed the
    // fast lane): the same inheritance as D245, measured against every recent full-green tree, not only develop-green.
    const reuse = docsDeltaFromGreen(target);
    if (reuse) {
      inheritGreen(target, reuse.tree, reuse.paths.length);
      return 0;
    }
    // D322: the long suite is the nightly cloud session's, never this machine's.
    if (byNight && !receiptRun) {
      const reason = offline
        ? 'origin could not be asked for receipts, so nothing was taken over'
        : 'waits for the nightly full gate in the cloud (D322). TILL_GATE_DEVELOP_FULL=local runs it here';
      writeStatus({ state: 'skipped', sha: target, subject: subjectOf(target), reason });
      console.log(`background gate: ${reason}`);
      return offline ? SETTLE_OFFLINE : SETTLE_NOTHING;
    }
    // A nearly full disk is not a verdict on the commit: untested, not red (see the same check in --with-lock).
    const space = checkFreeSpace();
    if (!space.ok) {
      console.error(`background gate: ${space.message}`);
      markUntested(target, space.message);
      return 2;
    }
    writeStatus({ state: 'running', sha: target, subject: subjectOf(target), log: process.env.TILL_GATE_LOG ?? '' });
    console.log(`background gate: ${subjectOf(target)}`);
    const dir = mkdtempSync(join(tmpdir(), 'till-gate-'));
    try {
      git(['worktree', 'add', '--detach', dir, target]);
      // The fresh worktree has no node_modules anywhere (root, app/, web/): link the main checkout's
      // where the lockfile is identical, `npm ci` where it is not (scripts/lib/gate-deps.mjs).
      const runCi = (/** @type {string} */ cwd) =>
        phaseCaptured(`npm ci (${relative(dir, cwd) || 'root'})`, 'npm', ['ci', '--no-audit', '--no-fund'], { cwd });
      const deps = provideDeps({ worktree: dir, source: MAIN, runCi });
      for (const step of deps.steps) console.log(`background gate: ${step.dir} node_modules ${step.how}`);
      if (preempted()) return stopByPush(target);
      if (!deps.ok) {
        // Critic LD-1: an install the commit itself broke (its lockfile) is red; anything else is untested.
        if (backgroundVerdict({ depsOk: false, depsCause: deps.cause, gateOk: false }).state === 'red') {
          console.error(`background gate: RED: ${deps.error}`);
          markRed(target, deps.error);
          return 1;
        }
        markUntested(target, `dependencies could not be provided: ${deps.error}`);
        return 2;
      }
      // D245: nobody waits on the background run, so it takes the patient load settings unless the pusher
      // set its own. With the 120 s default a loaded box turned slow suites into a false RED (23.11.2026).
      // The free space was checked above, before the checkout: the nested gate must not refuse a second time, or a
      // disk that dipped below the threshold meanwhile would turn the commit RED instead of untested.
      const options = { cwd: dir, env: backgroundTestEnv(process.env) };
      options.env = { ...options.env, TILL_GATE_MIN_FREE_GB: '0' };
      const web = () =>
        phase('web build', 'npm', ['run', 'build', '--prefix', 'web'], options) &&
        phase('check:aeo', 'npm', ['run', 'check:aeo', '--prefix', 'web'], options);
      const gateOk = receiptRun
        ? (!receiptRun.fillPlatform || runPlatformSuites(dir, options.env)) && (!receiptRun.runWeb || web())
        : phase('npm run gate', 'npm', ['run', 'gate'], options) && web();
      // D279: a push stopped this run; its failed phase says nothing about the commit.
      if (!gateOk && preempted()) return stopByPush(target);
      const verdict = backgroundVerdict({ depsOk: true, gateOk, depsIntactAfter: depsIntact(dir, deps.steps) });
      if (verdict.state === 'green' && receiptRun) {
        // The receipt plus what ran here: develop is green, but no tree is recorded (the cache records local full gates).
        markGreenByReceipt(target, cloud.text);
        return 0;
      }
      if (verdict.state === 'green') {
        // A fresh detached checkout of `target` is by construction the commit under test.
        recordTree(tree, 'gate');
        recordTree(tree, 'web');
        markGreen(target);
        return 0;
      }
      if (verdict.state === 'untested') {
        markUntested(target, 'node_modules vanished while the gate ran (a checkout was removed or reinstalled)');
        return 2;
      }
      markRed(target);
      return 1;
    } catch (error) {
      // D279: stopped mid-step (a git or npm call threw on the signal): not tested, not a crash.
      if (preempted()) return stopByPush(target);
      throw error;
    } finally {
      tryGit(['worktree', 'remove', '--force', dir]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

/** `background`, where a run that stopped on an error reads "not tested" (exit 2), never red (critic r2, N4). @param {string} sha */
function settled(sha) {
  try {
    return background(sha);
  } catch (error) {
    markUntested(sha, `the run stopped: ${/** @type {Error} */ (error).message.split('\n')[0]}`);
    return 2;
  }
}

// ---- Entry points. --------------------------------------------------------------------------------

function status() {
  const s = readStatus();
  const green = tryGit(['rev-parse', GREEN_REF]);
  tryGit(['fetch', '-q', 'origin', 'develop']);
  const tip = tryGit(['rev-parse', 'origin/develop']);
  console.log(`last background gate: ${stateLabel(s.state)}${s.subject ? `  ${s.subject}` : ''}${s.at ? `  (${s.at})` : ''}`);
  if (s.log) console.log(`log: ${s.log}`);
  if (s.reason) console.log(`reason: ${s.reason}`);
  if (s.verdict) console.log(`last tested verdict: ${stateLabel(s.verdict.state)}  ${s.verdict.subject ?? ''}  (${s.verdict.at ?? '?'})`);
  console.log(`develop-green: ${green ? subjectOf(green) : 'not set yet'}`);
  if (tip) console.log(`origin/develop: ${subjectOf(tip)}${green === tip ? '  (green)' : '  (not yet proven green)'}`);
  // D308: a cloud receipt for develop's tip, when origin holds one. Under ignore, origin is not asked (critic L2).
  const tipTree = tip ? tryGit(['rev-parse', `${tip}^{tree}`]) : null;
  const mode = receiptModeSetting(process.env);
  if (mode.warning) console.log(`WARNING ${mode.warning}`);
  if (mode.value === 'ignore') console.log('cloud receipt: not looked up (TILL_GATE_CLOUD_RECEIPT=ignore)');
  const found = tipTree && mode.value === 'accept' ? fetchReceipt(tipTree) : null;
  if (tipTree && found?.receipt) {
    const r = found.receipt;
    const node = r.counts?.node ?? {};
    const studio = r.counts?.studio ?? null;
    const usable = receiptDecision({ env: process.env, pushedTree: tipTree, localPlatform: process.platform, ...found });
    console.log(
      `cloud receipt: tree ${tipTree.slice(0, 10)}, commit ${r.commit.slice(0, 10)}, ${String(r.finishedAt ?? '?').slice(0, 16).replace('T', ' ')} UTC, ` +
        `${formatDuration(r.durationSec)}, node ${node.pass ?? '?'}/${node.tests ?? '?'} pass` +
        `${studio ? `, studio ${studio.passed ?? '?'}/${studio.tests ?? '?'} pass` : ''}, covers ${r.kinds.join('+')}` +
        `${usable.accept ? '' : ` (not used: ${usable.reason})`}`,
    );
    console.log(
      `cloud receipt: ${provenance(r, found.tagger, found.carrier)}; carried by ${found.carrier === 'branch' ? 'the branch claude/green-tree/' : 'the tag refs/till/green-tree/'}${tipTree.slice(0, 10)}; unsigned, the trust of a push with --no-verify (D308)`,
    );
  }
  // D322: the newest red cloud run that left its result, so the second run is one command away.
  const basis = tip && mode.value === 'accept' ? redBasis(gitRun, tip, receiptTimeoutMs(process.env).value) : null;
  const red = basis?.red;
  if (basis && basis.tree === null && basis.why === 'shallow') console.log('red cloud run: not known here, this checkout is shallow (gate:cloud -- --after reads the rest of the history itself)');
  else if (basis && basis.tree === null && basis.why !== 'none') console.log(`red cloud run: none to build on, ${basis.reason}. The next one is a full gate.`);
  if (red && !(green && tryGit(['merge-base', '--is-ancestor', red.commit, green]) !== null)) {
    const files = red.node.length + red.studio.length;
    const parts = Object.entries(red.stages).filter(([, state]) => state !== 'ok').map(([name, state]) => `${name} ${state}`);
    console.log(`red cloud run: ${subjectOf(red.commit)}, ${red.finishedAt.slice(0, 16).replace('T', ' ')} UTC: ${parts.join(', ')}; ${files} failed test file(s). After the fix, in a cloud session: npm run gate:cloud -- --after`);
  }
  // D308 follow-up: every receipt origin holds, by carrier (gate:cloud deletes those older than
  // TILL_GATE_CLOUD_RECEIPT_KEEP_DAYS after each pushed receipt).
  if (mode.value === 'accept') {
    const all = listReceipts(gitRun, receiptTimeoutMs(process.env).value);
    if (all === null) console.log('cloud receipts on origin: origin could not be asked');
    else {
      const tags = all.filter((r) => r.carrier === 'tag').length;
      const branches = all.length - tags;
      const ignored = branchSetting(process.env).value === 'ignore' && branches > 0 ? ' (branches not used: TILL_GATE_CLOUD_RECEIPT_BRANCH=ignore)' : '';
      console.log(`cloud receipts on origin: ${all.length} (${tags} tag${tags === 1 ? '' : 's'}, ${branches} branch${branches === 1 ? '' : 'es'})${ignored}`);
    }
  }
  return 0;
}

/**
 * @param {ReturnType<typeof gatedUpdates>} updates
 * @param {boolean} runIt
 * @param {boolean} fromHook only a real push queues the background gate
 * @param {ReturnType<typeof parsePushLines>} [pushed] every pushed ref, the unprotected branches included
 */
function gate(updates, runIt, fromHook, pushed = updates) {
  if (!downloadFlipOk(pushed.filter((u) => !isZeroSha(u.localSha)), runIt)) return 1;
  if (updates.length === 0) return 0;
  warnIfDevelopRed();

  /** @type {'none' | 'fast' | 'full'} */
  let lane = 'none';
  /** @type {string[]} */
  const paths = [];
  for (const update of updates) {
    const changed = changedPaths(update);
    lane = stricterLane(lane, planLane(changed, update.remoteRef, process.env));
    if (changed) paths.push(...changed);
  }
  let unique = [...new Set(paths)];
  if (lane === 'none') return 0;
  const tip = updates[updates.length - 1]?.localSha ?? '';
  // D279: code that already passed the full gate, now differing from it only in docs (a rebase onto other
  // sessions' docs commits), takes the fast lane over those docs paths instead of a second full gate.
  const onlyDevelop = updates.length === 1 && updates[0].remoteRef === DEVELOP_REF;
  const tipKinds = updates.length === 1 ? greenKinds(treeOf(tip)) : new Set();
  const reuse = lane === 'full' && onlyDevelop && !satisfiedByCache('full', tipKinds) ? docsDeltaFromGreen(tip) : null;
  if (reuse) {
    console.log(`pre-push: this tree differs from one that passed the full gate (${reuse.tree.slice(0, 10)}) only in ${reuse.paths.length} docs file(s) (D279)`);
    lane = 'fast';
    unique = reuse.paths;
  }

  const toDevelop = updates.some((u) => u.remoteRef === DEVELOP_REF);
  if (toDevelop) for (const s of [developGate(process.env), developFull(process.env)]) if (s.warning) console.log(`pre-push: WARNING ${s.warning}`);
  const refused = nightRefusedBy(process.env, process.platform);
  if (toDevelop && refused && developFull(process.env).value === 'cloud') console.log(`pre-push: ${refused} refuses the night's receipt, so develop's full gate runs on this machine`);
  const engine = unique.filter((p) => classifyPath(p) === 'engine');
  const why =
    reuse
      ? 'the code already passed the full gate, only docs differ (D279)'
      : lane === 'fast'
      ? 'land first: the full gate follows after the landing (D322)'
      : !toDevelop || updates.some((u) => u.remoteRef !== DEVELOP_REF)
        ? 'promotion to staging/main'
        : engine.length > 0
          ? `engine change, the money path (${engine.slice(0, 3).join(', ')}${engine.length > 3 ? ', ...' : ''})`
          : 'the change set could not be computed';
  console.log(`pre-push: ${lane.toUpperCase()} lane: ${unique.length} changed file(s), ${why}`);

  const kinds = tipKinds;
  if (satisfiedByCache(lane, kinds, unique)) {
    console.log('pre-push: this exact tree already passed this lane, nothing to re-run');
  } else {
    // D308: a cloud receipt for exactly the pushed tree stands in for the long suite (every update must push that tree).
    const trees = new Set(updates.map((u) => treeOf(u.localSha)));
    const promotion = updates.some((u) => u.remoteRef !== DEVELOP_REF);
    const cloud = lane === 'full' && trees.size === 1 ? cloudDecision([...trees][0], promotion) : null;
    if (cloud) for (const line of [...cloud.warnings.map((w) => `pre-push: WARNING ${w}`), cloud.line]) console.log(line);
    const receipt = cloud?.accept ? cloud : null;
    if (!workingTreeIs(tip)) {
      console.log('pre-push: WARNING the working tree is not the pushed commit (HEAD differs, or there are');
      console.log('pre-push:         uncommitted/untracked files). The blocking checks run on the working tree.');
    }
    if (!runIt) {
      if (lane === 'full' && !receipt) console.log('pre-push: would run: npm run gate, then web build + check:aeo (blocking)');
      else {
        if (receipt) {
          console.log(
            `pre-push: the cloud receipt replaces the long suite; the fast lane runs instead${receipt.fillPlatform ? ', plus the platform suites' : ''}` +
              `${receipt.runWeb ? ', plus web build + check:aeo' : ''}`,
          );
        }
        const plan = fastPhases(unique);
        const suites = plan.node ? selectTests(unique, allNodeTests(), (f) => readFileSync(f, 'utf8')) : [];
        console.log('pre-push: would run (blocking): check:style' +
          (plan.appTypecheck ? ', Studio typecheck' : '') +
          (plan.appAll ? ', all Studio tests' : plan.appTests.length ? `, Studio tests related to ${plan.appTests.length} file(s)` : '') +
          (plan.node ? `, dist build + ${suites.length} node suites` : '') +
          (plan.web ? ', web build + check:aeo' : ''));
      }
      if (toDevelop) console.log('pre-push: then: ' + (gatedByNight(process.env, process.platform) ? 'the nightly full gate in the cloud (D322)' : 'the full gate in the background (docs only since develop-green: none, D245)'));
      return 0;
    }
    const started = Date.now();
    const ok = receipt
      ? runWithReceipt(unique, tip, receipt)
      : lane === 'full'
        ? runFull(kinds, tip, toDevelop && fromHook)
        : runFast(unique, tip);
    const secs = Math.round((Date.now() - started) / 1000);
    if (!ok) {
      console.error(`pre-push: gate FAILED (${receipt ? 'fast lane + cloud receipt' : `${lane} lane`}, ${secs}s) - push blocked. Fix, or override with: git push --no-verify`);
      return 1;
    }
    console.log(`pre-push: gate PASSED (${receipt ? 'fast lane + cloud receipt' : `${lane} lane`}, ${secs}s)`);
  }
  if (toDevelop && fromHook) queueBackground(tip);
  return 0;
}

function main() {
  const argv = process.argv.slice(2);
  const value = (/** @type {string} */ name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };

  if (argv[0] === '--with-lock') {
    const [cmd, ...args] = argv.slice(1);
    if (!cmd) return 2;
    // A nearly full disk killed a gate halfway twice (03.11 and 13.12.2026, ENOSPC in mkdtemp): refuse up front,
    // before taking the lock, with the free space and the folder to clean. TILL_GATE_MIN_FREE_GB, default 5, 0 = off.
    const space = checkFreeSpace();
    if (!space.ok) {
      console.error(`pre-push: ${space.message}`);
      return 1;
    }
    // Every full gate passes through here, so this is the one place that gives it its heap (TILL_GATE_HEAP_MB).
    // TILL_IN_GATE=1 tells the node runner it runs inside a full gate, so its preflight adds the Studio stage.
    const env = { ...cleanEnv(), ...gateHeapEnv(process.env), TILL_IN_GATE: '1' };
    return withLock(`${cmd} ${args.join(' ')}`, () => spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', env }).status ?? 1);
  }
  if (argv[0] === '--record') {
    const kind = value('--record') ?? '';
    const head = tryGit(['rev-parse', 'HEAD']);
    const ok = kind !== '' && head !== null && record(head, kind);
    console.log(ok ? `gate: recorded this tree green (${kind})` : `gate: not recorded (${kind || 'no kind'}): the working tree has uncommitted or untracked changes`);
    return 0;
  }
  if (argv[0] === '--background') return settled(value('--background') ?? '');
  if (argv[0] === '--settle') {
    if (tryGit(['fetch', '-q', 'origin', 'develop']) === null) {
      console.error('gate:settle: origin could not be asked, nothing was done');
      return SETTLE_OFFLINE;
    }
    const code = settled(git(['rev-parse', 'origin/develop']));
    status();
    return code;
  }
  if (argv[0] === '--status') return status();
  if (argv[0] === '--plan') {
    const from = git(['rev-parse', value('--from') ?? 'origin/develop']);
    const to = git(['rev-parse', value('--to') ?? 'HEAD']);
    const ref = value('--ref') ?? 'develop';
    return gate([{ localRef: 'HEAD', localSha: to, remoteRef: `refs/heads/${ref}`, remoteSha: from }], argv.includes('--run'), false);
  }
  const pushed = parsePushLines(readFileSync(0, 'utf8'));
  return gate(gatedUpdates(pushed), true, true, pushed);
}

process.exitCode = main();
