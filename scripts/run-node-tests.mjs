#!/usr/bin/env node
/**
 * The node test suite, run under a HANG DETECTOR and a last-resort cap (D279).
 *
 * Why this exists: `node --test` waits forever on a test that hangs, and `--test-timeout` does NOT catch every hang:
 * a test whose teardown leaves the event loop busy, or whose async never settles, can wedge the whole runner
 * uninterruptibly. On 2026-09-18 that wedged the gate for ~17 hours. The timeout is still passed (it fails a runaway
 * file cleanly where it can), and this runner is the backstop that guarantees the suite ALWAYS terminates: when the
 * run prints NOTHING for the idle limit it SIGKILLs the whole process group, so a hang fails instead of hanging a
 * session.
 *
 * D279 (17.12.2026): the backstop used to be a fixed wall clock (15 minutes, 40 in the background gate), and a
 * run that was merely slow under a parallel session's load died as "hanging" after 36 to 40 minutes of healthy
 * work. A run that still prints is working; only silence is a hang. A three-hour cap stays as the guarantee.
 *
 * The limits are `scripts/lib/test-limits.mjs`, the same for a hand-run `npm run gate`, the push gate and the
 * background gate: TILL_TEST_TIMEOUT_MS (default 600000; in node 22 it bounds each test FILE, see
 * scripts/lib/load-retry.mjs), TILL_TEST_IDLE_MS (no output for this long = hung, default the timeout plus 120000),
 * TILL_TEST_WALL_MS (the cap, default 10800000) and TILL_TEST_CONCURRENCY (default from the machine's load: 4 quiet,
 * 3 moderate, 2 busy; the server-spinning suites drove an 8-core box to load 36 at eight).
 *
 * Gate economy (owner decision, 21.12.2026): three settings, all on by default.
 *  - TILL_TEST_LOAD_RETRY (1 = on, 0 = off). A file that TIMED OUT, was CANCELLED, or was in flight when the run was
 *    killed as HUNG is run once more, ALONE, at the end of the same run (budget TILL_TEST_RETRY_TIMEOUT_MS, default
 *    twice the per-file timeout). Passing alone counts green and prints
 *    `[run-node-tests] LOAD RETRY passed: <file> (first run: <reason>)`. A file with a real failure is never retried.
 *    Files a hung run never reached get one fresh pass at the normal concurrency. Rules: scripts/lib/load-retry.mjs.
 *  - TILL_TEST_RESUME (1 = on, 0 = off). A file that already passed on this exact git tree (clean checkout, same
 *    Node) is skipped, so a run that died halfway resumes instead of restarting. Never across trees; nothing is
 *    recorded or skipped on a dirty checkout. Cache: <git common dir>/till-gate-runs/pass-cache/<tree>.json, pruned
 *    after 7 days. Rules: scripts/lib/pass-cache.mjs.
 *  - TILL_GATE_PREFLIGHT (1 = on, 0 = off). A whole-suite run (no file arguments) runs the quick convention and
 *    seam guards FIRST and stops there when one is red; inside a full gate (TILL_IN_GATE=1, set by
 *    `pre-push-gate.mjs --with-lock`) the Studio preflight follows (vitest related + the Studio audit tests); then
 *    the rest of the suite runs, without the preflight files. The set: scripts/lib/gate-preflight.mjs.
 *
 *  - TILL_TEST_RESULT_FILE (unset = off): where the run writes `{ complete, failed: [test files] }` at its end, for the
 *    second run after a red cloud gate (D322, scripts/lib/red-run.mjs). `complete` is false when a stage did not run or
 *    ended red without naming a file.
 *
 * The temp folders (2026-12-13): the children get ONE private temp root (`$TMPDIR/till-run-*`, passed as
 * TMPDIR, TMP and TEMP) that this runner removes when the run ends, on success, on failure, on the wall-clock
 * timeout and on SIGINT/SIGTERM/SIGHUP, so a test that never cleans its `mkdtemp` folder can no longer fill the
 * disk (35'000 folders on 03.11.2026, 12'201 and 20 GB on 13.12.2026). `TILL_TEST_KEEP_TMP=1` keeps the root and
 * prints its path at the end, for debugging a failed test. A SIGKILL of this runner itself can leak the root, and so can
 * a process outside the test group (its own process group) that keeps writing while the root is removed: the
 * runner then says so on stderr and the exit code is unaffected.
 * The lib is `scripts/lib/test-tmp.mjs`.
 *
 * `TILL_TEST_NO_FULLFSYNC=1` (default here; set it to 0 to run fully durable) lets the file-backed
 * stores the suites open skip macOS's F_FULLFSYNC drive-cache flush while keeping `synchronous=EXTRA`.
 * The store honours it only inside a node:test child process (a non-empty `NODE_TEST_CONTEXT`), never
 * in `till up` / `till serve` / `till mcp`; a process a TEST spawns inherits it, which is accepted
 * because it is still a test. The reasoning and the measurement are on `applyDurableSync` in
 * `src/core/store/sqlite-store.ts`, and `test/core/store-durability.test.mjs` asserts production
 * durability with it cleared.
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decideAfterFullRun, retryOutcome } from './lib/studio-retry.mjs';
import { STUDIO_RELATED_SETTING, changedSince, preflightBase, preflightEnabled, splitPreflight, studioAuditFiles, studioPreflightPlan, studioRelatedEnabled, studioRelatedSetting } from './lib/gate-preflight.mjs';
import { gitEnv } from './lib/git-env.mjs';
import { classifyPass, loadRetryEnabled, retryTimeoutMs, retryVerdict } from './lib/load-retry.mjs';
import { currentKey, keyStillHolds, prunePassCache, readPassed, recordPassed, repoName, resumeEnabled } from './lib/pass-cache.mjs';
import { orderForRun, testLimits } from './lib/test-limits.mjs';
import { createRunTmpRoot, finishRunTmpRoot, tmpEnv } from './lib/test-tmp.mjs';

const LIMITS = testLimits(process.env, { cpus: availableParallelism(), load1: loadavg()[0] });
const CONCURRENCY = LIMITS.concurrency;
const PER_TEST_MS = LIMITS.perTestMs;
const RUN_FILES = fileURLToPath(new URL('./lib/run-files.mjs', import.meta.url));
/** @param {string} line */
const say = (line) => process.stderr.write(`[run-node-tests] ${line}\n`);

/** test/*.test.mjs plus test/<dir>/*.test.mjs, matching the original glob, resolved here so the
 *  spawn does not depend on the shell expanding a glob. */
function collectTestFiles() {
  const files = [];
  for (const entry of readdirSync('test', { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.test.mjs')) {
      files.push(join('test', entry.name));
    } else if (entry.isDirectory()) {
      for (const name of readdirSync(join('test', entry.name))) {
        if (name.endsWith('.test.mjs')) files.push(join('test', entry.name, name));
      }
    }
  }
  return files.sort();
}

/** git in the cwd, with the repository-locating GIT_* variables removed; null when it fails. @param {string[]} args */
function git(args) {
  try {
    return execFileSync('git', args, { env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

// Explicit files on the command line run instead of the whole suite: the change-aware pre-push gate
// (`scripts/pre-push-gate.mjs`) passes only the suites a docs or web change can reach. No argument is
// the whole suite, exactly as before.
// The longest files start first (`LONGEST_FIRST`), so none of them runs alone at the end of the run.
const wholeSuite = process.argv.length <= 2;
const files = orderForRun(process.argv.length > 2 ? process.argv.slice(2) : collectTestFiles());
if (files.length === 0) {
  console.error('[run-node-tests] no test files found under test/');
  process.exit(1);
}

// detached: true makes the child a process-group leader, so a SIGKILL to -pid reaps every worker it
// spawned (a plain child.kill leaves the --test workers orphaned, which is the debris that squatted
// ports across the 17h incident).
// D266: a `till` process attaches the bundled EBICS wire by default and, on macOS, keeps the keystore
// passphrase in the login Keychain. A suite must never reach a bank or a real Keychain, so the run
// starts with the wire off; the suites that test the wire set their own values.
let tmpRoot;
try {
  tmpRoot = createRunTmpRoot();
} catch (err) {
  console.error(`[run-node-tests] cannot make the test temp folder (is the disk full?): ${err.message}`);
  process.exit(1);
}

/** What TILL_TEST_RESULT_FILE gets: the files that stayed red, and whether every file was run and named. */
const result = { complete: true, failed: /** @type {string[]} */ ([]) };

// ---- The pass cache (TILL_TEST_RESUME). -------------------------------------------------------------------------
const resume = (() => {
  if (!resumeEnabled(process.env)) return { key: null, reason: 'TILL_TEST_RESUME=0' };
  return currentKey(git, process.version);
})();
/** @type {string[]} repo-relative names waiting to be written */
let pendingPasses = [];
let recording = resume.key !== null;
function flushPasses() {
  if (!recording || resume.key === null || pendingPasses.length === 0) return;
  const batch = pendingPasses;
  pendingPasses = [];
  // The code under test must still be the tree the key names: an edit during the run stops the recording.
  if (!keyStillHolds(git, resume.key)) {
    recording = false;
    say('RESUME: the checkout changed during the run, so no further passes are recorded for it.');
    return;
  }
  try {
    recordPassed(resume.key, batch);
  } catch (err) {
    recording = false;
    say(`RESUME: could not write the pass cache (${err.message}); the run goes on without it.`);
  }
}
/** @param {string} file */
function notePass(file) {
  if (!recording || resume.key === null) return;
  const name = repoName(resume.key.root, file);
  if (name !== null) pendingPasses.push(name);
}
const flushTimer = setInterval(flushPasses, 60_000);
flushTimer.unref();

// Every exit path below ends in process.exit, so this one handler is where the root goes.
process.on('exit', () => {
  flushPasses();
  const result = finishRunTmpRoot(tmpRoot, process.env);
  if (result.kept) console.error(`[run-node-tests] TILL_TEST_KEEP_TMP=1: the test temp folder is kept at ${tmpRoot}`);
  else if (result.error) console.error(`[run-node-tests] could not remove the test temp folder ${tmpRoot}: ${result.error}`);
});

const env = {
  ...process.env,
  ...tmpEnv(tmpRoot),
  TILL_TEST_NO_FULLFSYNC: process.env.TILL_TEST_NO_FULLFSYNC ?? '1',
  TILL_EBICS_RUNTIME: process.env.TILL_EBICS_RUNTIME ?? 'off',
  TILL_EBICS_KEYSTORE_UNLOCK: process.env.TILL_EBICS_KEYSTORE_UNLOCK ?? 'file',
  // This run's own result: a suite that starts a runner of its own must not write it.
  TILL_TEST_RESULT_FILE: '',
  TILL_STUDIO_RESULT_FILE: '',
};
// A reader that goes away (`| head`) must not crash the runner while the suite still runs: drop the output, keep going.
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});

const started = Date.now();
/** @type {import('node:child_process').ChildProcess | null} */
let current = null;

// The child is detached (its own process group), so a Ctrl-C or a kill aimed at this runner never reaches it:
// forward the signal to the group, wait a moment for it to stop, then exit so the temp root is removed.
// SIGHUP is handled too (a closed terminal): a run started under `nohup` is therefore stopped by it as well.
const SIGNALS = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 };
let signalled = 0;
for (const [name, number] of Object.entries(SIGNALS)) {
  process.on(name, () => {
    if (signalled) return;
    signalled = 128 + number;
    process.stderr.write(`\n[run-node-tests] ${name}: stopping the test run and removing its temp folder.\n`);
    const pid = current?.pid;
    if (pid === undefined) process.exit(signalled);
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      /* group already gone */
    }
    setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        /* group already gone */
      }
      process.exit(signalled);
    }, 3000);
  });
}

/**
 * One `run-files.mjs` invocation, under the hang detector and the cap.
 * @param {string[]} passFiles
 * @param {{ concurrency: number, timeoutMs: number, idleMs: number }} opts
 * @returns {Promise<{ code: number | null, killed: 'hung' | 'cap' | null, records: Map<string, import('./lib/load-retry.mjs').FileRecord>, seen: Set<string> }>}
 */
function runPass(passFiles, opts) {
  return new Promise((done) => {
    // The output goes through a pipe (the hang detector reads it), which would switch node's reporter from `spec` to
    // `tap` for a person at a terminal: keep the reporter they had. The run itself is `./lib/run-files.mjs`: node's
    // `run()` API keeps the file order (`node --test` sorts it), so the longest files start first.
    const args = [RUN_FILES, String(opts.concurrency), String(opts.timeoutMs), process.stdout.isTTY ? 'spec' : 'tap', '--report', ...passFiles];
    const child = spawn(process.execPath, args, { stdio: ['inherit', 'pipe', 'pipe', 'pipe'], detached: true, env });
    current = child;
    /** @type {Map<string, import('./lib/load-retry.mjs').FileRecord>} */
    const records = new Map();
    /** @type {Set<string>} */
    const seen = new Set();
    let lastOutput = Date.now();
    /** @type {'hung' | 'cap' | null} */
    let killed = null;
    let exitCode = /** @type {number | null} */ (null);
    let exited = false;
    let reportEnded = false;
    let finished = false;
    /** @type {Map<string, Set<string>>} every failure type a file reported, whenever it arrived */
    const lateFails = new Map();
    const finish = () => {
      if (finished) return;
      finished = true;
      for (const [file, types] of lateFails) {
        const record = records.get(file);
        if (record) record.types = [...new Set([...record.types, ...types])];
      }
      clearInterval(watchdog);
      current = null;
      done({ code: exitCode, killed, records, seen });
    };

    child.stdout?.on('data', (chunk) => {
      lastOutput = Date.now();
      process.stdout.write(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      lastOutput = Date.now();
      process.stderr.write(chunk);
    });
    const report = /** @type {import('node:stream').Readable} */ (child.stdio[3]);
    let buffer = '';
    report.setEncoding('utf8');
    report.on('data', (chunk) => {
      buffer += chunk;
      for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof event.file !== 'string') continue;
        seen.add(event.file);
        if (event.e === 'fail') {
          const known = lateFails.get(event.file) ?? new Set();
          known.add(String(event.type));
          lateFails.set(event.file, known);
        }
        if (event.e === 'done') {
          records.set(event.file, { file: event.file, passed: event.passed === true, types: event.types ?? [], ms: event.ms ?? 0 });
          if (event.passed === true && (event.types ?? []).length === 0) notePass(event.file);
        }
      }
    });
    report.on('end', () => {
      reportEnded = true;
      if (exited) finish();
    });
    report.on('error', () => {});

    /** @param {'hung' | 'cap'} why @param {string} message */
    const kill = (why, message) => {
      if (killed) return;
      killed = why;
      process.stderr.write(`\n[run-node-tests] ${message} Killing the run (SIGKILL to the process group).\n`);
      try {
        process.kill(-(child.pid ?? 0), 'SIGKILL');
      } catch {
        /* group already gone */
      }
      child.kill('SIGKILL');
      // Give the OS a beat to reap, then go on with what was reported: a process outside the group may hold a pipe.
      setTimeout(finish, 2000).unref();
    };
    const watchdog = setInterval(() => {
      const now = Date.now();
      if (now - lastOutput >= opts.idleMs) {
        kill('hung', `HUNG: no output for ${Math.round((now - lastOutput) / 1000)}s, a test is hanging.`);
      } else if (now - started >= LIMITS.capMs) {
        kill('cap', `CAP: the run passed its last-resort limit of ${Math.round(LIMITS.capMs / 1000)}s (TILL_TEST_WALL_MS).`);
      }
    }, Math.max(250, Math.min(5000, Math.floor(Math.min(opts.idleMs, LIMITS.capMs) / 4))));
    // Do not let the watchdog itself keep the process alive.
    watchdog.unref();

    child.on('exit', (code, signal) => {
      exited = true;
      exitCode = signal ? 1 : code;
      if (signalled) return; // the signal handler owns the exit
      if (reportEnded) finish();
      else setTimeout(finish, 1000).unref();
    });
    child.on('error', (err) => {
      console.error('[run-node-tests] failed to launch the test run:', err.message);
      exited = true;
      exitCode = 1;
      finish();
    });
  });
}

/**
 * A set of files through the main pass, a fresh pass for files a hung run never reached, and the load retry.
 * @param {string[]} stageFiles
 * @param {string} label
 * @returns {Promise<boolean>} green
 */
async function runStage(stageFiles, label) {
  if (stageFiles.length === 0) return true;
  say(
    `${label}: ${stageFiles.length} file(s), ${CONCURRENCY} at a time (${LIMITS.concurrencyFrom === 'env' ? 'TILL_TEST_CONCURRENCY' : `load ${loadavg()[0].toFixed(1)}`}), ` +
      `per file ${Math.round(PER_TEST_MS / 1000)}s, hung after ${Math.round(LIMITS.idleMs / 1000)}s without output`,
  );
  const main = await runPass(orderForRun(stageFiles), { concurrency: CONCURRENCY, timeoutMs: PER_TEST_MS, idleMs: LIMITS.idleMs });
  const first = classifyPass(stageFiles, main);
  const real = [...first.real];
  const load = [...first.load];
  let unexplained = main.killed === null && main.code !== 0 && real.length === 0 && load.length === 0;
  if (first.notStarted.length > 0) {
    say(`${first.notStarted.length} file(s) the hung run never reached get one fresh pass.`);
    const cont = await runPass(first.notStarted, { concurrency: CONCURRENCY, timeoutMs: PER_TEST_MS, idleMs: LIMITS.idleMs });
    const next = classifyPass(first.notStarted, cont);
    real.push(...next.real, ...next.notStarted.map((file) => ({ file, reason: 'not run: the fresh pass was killed as hung too' })));
    load.push(...next.load);
    unexplained ||= cont.killed === null && cont.code !== 0 && next.real.length === 0 && next.load.length === 0;
  }
  if (unexplained) say(`${label}: the run exited non-zero without a failing file: red.`);

  let stillFailing = load;
  if (load.length > 0 && main.killed !== 'cap' && loadRetryEnabled(process.env)) {
    if (real.length > 0) {
      say(`${label}: ${real.length} file(s) failed for real, so the ${load.length} load failure(s) are not retried: red either way.`);
    } else {
      const timeoutMs = retryTimeoutMs(process.env, PER_TEST_MS);
      say(`LOAD RETRY: ${load.length} file(s) timed out, were cancelled or hung under load; each runs once more, alone (per file ${Math.round(timeoutMs / 1000)}s).`);
      for (const l of load) say(`  ${l.file} (first run: ${l.reason})`);
      const retryFiles = load.map((l) => l.file);
      // The same hang detector: a file alone that prints nothing for the idle limit is hung, not slow.
      const again = await runPass(retryFiles, { concurrency: 1, timeoutMs, idleMs: LIMITS.idleMs });
      const verdict = retryVerdict(load, classifyPass(retryFiles, again));
      for (const r of verdict.recovered) say(`LOAD RETRY passed: ${r.file} (first run: ${r.reason})`);
      for (const r of verdict.stillFailing) say(`LOAD RETRY failed again: ${r.file} (${r.reason})`);
      say(`LOAD RETRY: ${verdict.recovered.length} of ${load.length} file(s) passed alone, ${verdict.stillFailing.length} still failing.`);
      stillFailing = verdict.stillFailing;
    }
  }
  const red = [...real, ...stillFailing];
  for (const r of red) say(`FAILED: ${r.file} (${r.reason})`);
  result.failed.push(...red.map((r) => r.file));
  if (unexplained) result.complete = false;
  return red.length === 0 && !unexplained;
}

/**
 * One Studio vitest run for the preflight, with vitest's JSON report beside the normal output (for the load retry).
 * @param {string[]} args
 */
function studioRun(args) {
  const dir = mkdtempSync(join(tmpdir(), 'till-studio-pre-'));
  const out = join(dir, 'report.json');
  const result = spawnSync('npx', [...args, '--reporter=default', '--reporter=json', `--outputFile.json=${out}`], {
    cwd: 'app', stdio: 'inherit', env: { ...process.env }, timeout: LIMITS.idleMs, killSignal: 'SIGKILL',
  });
  let report = null;
  try { report = JSON.parse(readFileSync(out, 'utf8')); } catch { /* no report: the decision treats it as unknown */ }
  rmSync(dir, { recursive: true, force: true });
  return { ...result, report };
}

/** The Studio preflight (inside a full gate only): vitest related to the changed Studio files, plus the audit tests. */
function studioPreflight() {
  if (!existsSync(join('app', 'node_modules'))) {
    say('Studio preflight: app/node_modules is missing, skipped (the Studio stage of the gate reports it).');
    return true;
  }
  const base = preflightBase(git, process.env);
  const withRelated = studioRelatedEnabled(process.env);
  const related = studioRelatedSetting(process.env);
  if (related.warning) say(`Studio preflight: ${related.warning}`);
  if (!withRelated) say(`Studio preflight: the related tests are skipped (${STUDIO_RELATED_SETTING}=${related.raw}); the Studio stage runs every test.`);
  const plan = studioPreflightPlan(base ? changedSince(git, base) : [], studioAuditFiles('app'), { related: withRelated });
  const workers = `--maxWorkers=${process.env.TILL_STUDIO_WORKERS ?? '4'}`;
  const runs = [];
  if (plan.audit.length > 0) runs.push({ what: `${plan.audit.length} Studio audit test(s)`, args: ['vitest', 'run', workers, ...plan.audit] });
  if (plan.related.length > 0) {
    runs.push({ what: `Studio tests related to ${plan.related.length} changed file(s)`, args: ['vitest', 'related', '--run', '--passWithNoTests', workers, ...plan.related] });
  }
  for (const run of runs) {
    const t0 = Date.now();
    say(`Studio preflight: ${run.what} ...`);
    // A preflight that overruns says nothing about the code: it is skipped, and the full Studio stage decides.
    const result = studioRun(run.args);
    const secs = Math.round((Date.now() - t0) / 1000);
    if (result.error || result.status === null) {
      say(`Studio preflight: ${run.what} did not finish (${result.error?.message ?? result.signal}) after ${secs}s, skipped.`);
      continue;
    }
    if (result.status !== 0) {
      // The same load retry as the Studio stage (scripts/gate-studio.mjs): the failed files once more, alone.
      const appDir = join(process.cwd(), 'app');
      const decision = decideAfterFullRun({ exitCode: result.status, report: result.report, appDir, env: process.env });
      let recovered = false;
      if (decision.action === 'retry') {
        say(`Studio preflight: LOAD RETRY of ${decision.files.length} failed file(s), alone (--maxWorkers=1)`);
        const again = studioRun(['vitest', 'run', '--maxWorkers=1', ...decision.files]);
        const outcome = retryOutcome(decision.files, { exitCode: again.status, report: again.report, appDir });
        for (const f of outcome.recovered) say(`Studio preflight: LOAD RETRY passed: ${f}`);
        for (const f of outcome.stillFailing) say(`Studio preflight: LOAD RETRY failed again: ${f}`);
        recovered = outcome.stillFailing.length === 0;
      }
      if (!recovered) {
        say(`PREFLIGHT red: ${run.what} failed after ${secs}s; the rest of the suite does not run (TILL_GATE_PREFLIGHT=0 runs everything).`);
        return false;
      }
    }
    say(`Studio preflight: ${run.what} ok (${secs}s)`);
  }
  return true;
}

async function main() {
  let toRun = files;
  if (resume.key !== null) {
    const removed = prunePassCache(resume.key.dir);
    if (removed > 0) say(`RESUME: pruned ${removed} pass-cache file(s) older than 7 days.`);
    const passed = readPassed(resume.key);
    toRun = files.filter((f) => {
      const name = repoName(resume.key.root, f);
      return name === null || !passed.has(name);
    });
    const skipped = files.length - toRun.length;
    if (skipped > 0) {
      say(`RESUME: ${skipped} file(s) already passed on this tree (${resume.key.tree.slice(0, 10)}), skipped; ${toRun.length} to run. TILL_TEST_RESUME=0 runs everything.`);
    }
  } else if (resumeEnabled(process.env)) {
    say(`RESUME: off for this run (${resume.reason}): every file runs and no pass is recorded.`);
  }
  if (toRun.length === 0) {
    say('every file already passed on this tree: nothing to run.');
    return 0;
  }

  if (wholeSuite && preflightEnabled(process.env)) {
    const { preflight, rest } = splitPreflight(toRun);
    const t0 = Date.now();
    if (!(await runStage(preflight, 'PREFLIGHT (convention and seam guards)'))) {
      say(`PREFLIGHT red after ${Math.round((Date.now() - t0) / 1000)}s: the rest of the suite does not run (TILL_GATE_PREFLIGHT=0 runs everything).`);
      result.complete = false;
      return 1;
    }
    if (preflight.length > 0) say(`PREFLIGHT ok (${preflight.length} file(s), ${Math.round((Date.now() - t0) / 1000)}s).`);
    if (process.env.TILL_IN_GATE === '1' && !studioPreflight()) {
      result.complete = false;
      return 1;
    }
    return (await runStage(rest, 'the rest of the suite')) ? 0 : 1;
  }
  return (await runStage(toRun, 'the suite')) ? 0 : 1;
}

main().then(
  (code) => {
    const file = process.env.TILL_TEST_RESULT_FILE;
    if (file && !signalled) writeFileSync(file, JSON.stringify(result));
    if (!signalled) process.exit(code);
  },
  (err) => {
    console.error('[run-node-tests] the runner failed:', err?.stack ?? err);
    process.exit(1);
  },
);
