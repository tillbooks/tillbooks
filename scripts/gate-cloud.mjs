#!/usr/bin/env node
/**
 * `npm run gate:cloud`: the full gate in a Claude cloud session, ending in a receipt the pre-push hook accepts (D308,
 * owner 21.12.2026). Rules, settings and the receipt format: `scripts/lib/cloud-receipt.mjs`.
 *
 * ZERO CONFIG. In a cloud session, on a checkout of a commit that is already on origin, just run:
 *
 *   npm run gate:cloud              (sets up what is missing, runs the gate, writes and pushes the receipt)
 *   npm run gate:cloud -- --check   (says what it would set up and run; runs nothing and changes no file. With --after
 *                                   a shallow checkout fetches the rest of its history first)
 *   npm run gate:cloud -- --after [red commit or tree]   (D322, after a red run: only what failed and what the fix
 *                                   reaches; the full run when a limit says so. Rules: scripts/lib/red-run.mjs)
 *
 * What it does, in order, with one line per step it takes:
 *  1. the session's checkout must be clean and its HEAD on an origin branch (a pushed commit);
 *  2. the three conditions of the cloud trial, met by itself (TILL_GATE_CLOUD_SETUP=auto, the default; `check` only
 *     checks and refuses, and each step has its own switch, see the lib):
 *     - TZ not Europe/Zurich: the gate's children get TZ=Europe/Zurich;
 *     - gitleaks missing: `go install github.com/zricethezav/gitleaks/v8@latest` into /usr/local/bin as root (else
 *       `$(go env GOPATH)/bin`, put in front of PATH);
 *     - running as root: creates the user `tillgate` once (`useradd -m`) and runs every gate step as it, through
 *       `runuser -u tillgate --` (or `su`);
 *  3. a FRESH checkout of the commit (critic H1, M3; TILL_GATE_CLOUD_CHECKOUT): `git worktree add --detach` into a
 *     directory created for the run and owned by the gate user, or a full local clone when the gate user cannot read
 *     the shared git dir. The session's checkout and the shared .git are never handed to anyone, and its
 *     node_modules and dist are never used: `npm ci` runs in root, `app/` and `web/` of the fresh checkout;
 *  4. the stages of `npm run gate:unlocked` there, one after the other and every one even after a red one
 *     (TILL_GATE_CLOUD_RED=all, the default; `stop` ends at the first), with TILL_TEST_CONCURRENCY defaulting to the
 *     core count, TILL_IN_GATE=1, the gate heap, and unless set TILL_GATE_PREFLIGHT=0 (only under `all`: a red guard
 *     must not end the run) and TILL_GATE_PREFLIGHT_STUDIO_RELATED=0 (the Studio stage runs every Studio test); then the website build and check:aeo (TILL_GATE_CLOUD_WEB=0 skips them, and the receipt then does
 *     not cover `web`, so the hook still builds the website locally);
 *  5. on exit 0, with the fresh checkout still at the commit and clean: an annotated tag at
 *     `refs/till/green-tree/<tree>` on the commit, written by the session's user (root keeps the push), then
 *     `git push origin +refs/till/green-tree/<tree>` (TILL_GATE_CLOUD_PUSH=0 writes it locally only);
 *  6. when origin refuses the tag (a cloud session's git proxy lets it push `claude/*` branches only, HTTP 403 on
 *     22.12.2026), the same receipt goes out as the branch `claude/green-tree/<tree>`, by itself
 *     (TILL_GATE_CLOUD_RECEIPT_CARRIER = auto, the default | tag | branch);
 *  7. after a pushed receipt: receipts on origin older than TILL_GATE_CLOUD_RECEIPT_KEEP_DAYS (default 14; 0 keeps
 *     all) are deleted, except those of develop's, staging's and main's trees and the one just written. A prune that
 *     cannot read what it needs deletes nothing; a failed delete is a warning, never a red run.
 *
 * A red run under `all` pushes its result, the names of what failed, as the branch `claude/gate-night/<tree>`.
 *
 * The full log goes to `<git common dir>/till-gate-runs/cloud-<time>-<sha>.log` as well as to the screen.
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { accessSync, chmodSync, constants, copyFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { arch, availableParallelism, cpus, homedir, hostname, platform, release, tmpdir, totalmem, userInfo } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CHECKOUT_SETTING,
  CLOUD_SETUP_SETTING,
  asUserCommand,
  buildReceipt,
  carrierSetting,
  cloudPreflightEnv,
  checkoutSetting,
  cloudConcurrency,
  countsBackstop,
  formatDuration,
  hiddenIndexEntries,
  localRun,
  parseCounts,
  planSetup,
  keepDaysSetting,
  receiptRef,
  receiptTagText,
  receiptTimeoutMs,
  setupEnv,
  setupSettings,
} from './lib/cloud-receipt.mjs';
import { gitEnv } from './lib/git-env.mjs';
import { publishReceipt, publishRed, pruneReceipts, redBasis, writeReceiptCommit } from './lib/receipt-git.mjs';
import { studioAuditFiles } from './lib/gate-preflight.mjs';
import { gateHeapEnv } from './lib/push-gate.mjs';
import { RED_VERSION, STAGES, describePlan, planRepair, redSetting, repairLimits, stageResult } from './lib/red-run.mjs';

/** @param {string} line */
const say = (line) => console.log(`gate:cloud: ${line}`);

// No repository-locating GIT_* variable reaches git or a child (`gitEnv`, the same reason as in pre-push-gate.mjs).

/** @param {string[]} args @param {string} [cwd] */
function git(args, cwd) {
  return execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

/** @param {string[]} args @param {string} [cwd] */
function tryGit(args, cwd) {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
}

/** @param {string} name @param {string} [path] */
function onPath(name, path = process.env.PATH ?? '') {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      /* not here */
    }
  }
  return null;
}

/**
 * A command's trimmed stdout, or null when it fails.
 * @param {string} cmd @param {string[]} args @param {Record<string, string>} [extra]
 */
function output(cmd, args, extra = {}) {
  const r = spawnSync(cmd, args, { env: gitEnv(extra), encoding: 'utf8' });
  return r.status === 0 ? (r.stdout ?? '').trim() : null;
}

/** @param {string} message */
function refuse(message) {
  console.error(`gate:cloud: REFUSED. ${message}`);
  console.error('gate:cloud: no receipt written.');
  return 1;
}

/** @typedef {{ user: string, home: string, runuser: boolean } | null} AsUser  the gate user a root session runs as */

/**
 * Run a command with its output on screen and in the log, as the gate user when there is one.
 * @param {string} label @param {string} cmd @param {string[]} args
 * @param {{ cwd: string, extra?: Record<string, string>, log: import('node:fs').WriteStream, as?: AsUser }} options
 *   `extra`: variables laid over the clean environment
 * @returns {Promise<boolean>}
 */
function run(label, cmd, args, { cwd, extra = {}, log, as = null }) {
  const started = Date.now();
  say(`${label}${as ? ` (as ${as.user})` : ''} ...`);
  log.write(`\n===== ${label} =====\n`);
  const env = gitEnv(extra);
  const call = as
    ? asUserCommand({ user: as.user, home: as.home, runuser: as.runuser, vars: { ...extra, PATH: env.PATH ?? '' }, cmd: [cmd, ...args] })
    : { file: cmd, args };
  return new Promise((done) => {
    const child = spawn(call.file, call.args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => {
        process.stdout.write(chunk);
        log.write(chunk);
      });
    }
    child.on('error', (error) => log.write(`spawn failed: ${error.message}\n`));
    child.on('close', (code) => {
      const secs = Math.round((Date.now() - started) / 1000);
      say(`${label} ${code === 0 ? 'ok' : `FAILED (exit ${code})`} after ${secs}s`);
      done(code === 0);
    });
  });
}

/** @type {Array<() => void>} undone on exit, whatever happens (the fresh checkout removed) */
const undo = [];
function undoAll() {
  while (undo.length > 0) undo.pop()?.();
}
process.on('exit', undoAll);
for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) process.on(signal, () => process.exit(130));

/**
 * Root only: the gate user, created once.
 * @param {string} name @returns {AsUser | string} the user, or why it failed
 */
function gateUser(name) {
  if (output('id', ['-u', name]) === null) {
    const made = spawnSync('useradd', ['-m', '-s', '/bin/sh', name], { stdio: 'inherit' });
    if (made.status !== 0) return `useradd -m ${name} failed`;
    say(`setup: created the user ${name} (useradd -m), so the gate does not run as root`);
  } else {
    say(`setup: the user ${name} exists, the gate runs as it`);
  }
  const home = (output('getent', ['passwd', name]) ?? '').split(':')[5] || `/home/${name}`;
  return { user: name, home, runuser: onPath('runuser') !== null };
}

/**
 * Hand a path created for this run to the gate user (only ever the fresh checkout's own directory).
 * @param {AsUser} as @param {string} path
 */
function giveTo(as, path) {
  if (!as) return true;
  return spawnSync('chown', ['-R', `${as.user}:`, path], { stdio: 'inherit' }).status === 0;
}

/**
 * The fresh checkout of `commit` at `<base>/wt` (critic H1, M3), as a worktree or a clone (TILL_GATE_CLOUD_CHECKOUT).
 * @param {{ commit: string, common: string, base: string, as: AsUser, mode: 'auto' | 'worktree' | 'clone',
 *   log: import('node:fs').WriteStream, originUrl: string | null }} input
 * @returns {Promise<{ dir: string, how: 'worktree' | 'clone' } | string>} the checkout, or why there is none
 */
async function freshCheckout({ commit, common, base, as, mode, log, originUrl }) {
  const dir = join(base, 'wt');
  // `auto`: a worktree for the session's own user, a full clone for a separate gate user. A worktree's git dir stays
  // the session user's, so the gate user's git refuses to clone from it ("dubious ownership", first full run, 22.12.2026).
  if (mode === 'worktree' || (mode === 'auto' && !as)) {
    if (tryGit(['worktree', 'add', '--detach', '--quiet', dir, commit]) === null) return `git worktree add ${dir} failed`;
    undo.push(() => {
      tryGit(['worktree', 'remove', '--force', dir]);
      tryGit(['worktree', 'prune']);
    });
    if (!giveTo(as, dir)) return `chown of ${dir} failed`;
    // The gate user's own git config trusts the fresh checkout and the shared git dir it points to; nothing is changed
    // on the session's checkout or the shared .git.
    if (as) {
      for (const path of [dir, common]) {
        await run(`setup: ${as.user} trusts ${path} (its own ~/.gitconfig, safe.directory)`, 'git', ['config', '--global', '--add', 'safe.directory', path], {
          cwd: base,
          log,
          as,
        });
      }
    }
    const readable = await run('setup: the gate user reads the fresh checkout', 'git', ['-C', dir, 'cat-file', '-e', `${commit}^{commit}`], { cwd: base, log, as });
    if (readable) return { dir, how: 'worktree' };
    return `${as?.user ?? 'the gate user'} cannot read the shared git dir ${common} (${CHECKOUT_SETTING}=${mode})`;
  }
  if (tryGit(['clone', '--quiet', '--no-hardlinks', '--no-checkout', common, dir]) === null) return `git clone of ${common} failed`;
  tryGit(['-C', dir, 'fetch', '--quiet', common, '+refs/remotes/origin/*:refs/remotes/origin/*']);
  if (originUrl) tryGit(['-C', dir, 'remote', 'set-url', 'origin', originUrl]);
  if (tryGit(['-C', dir, 'checkout', '--quiet', '--detach', commit]) === null) return `checkout of ${commit} in the clone failed`;
  if (!giveTo(as, dir)) return `chown of ${dir} failed`;
  if (as) {
    await run(`setup: ${as.user} trusts ${dir} (its own ~/.gitconfig, safe.directory)`, 'git', ['config', '--global', '--add', 'safe.directory', dir], {
      cwd: base,
      log,
      as,
    });
  }
  return { dir, how: 'clone' };
}

/** @param {string} file */
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * D322: what `--after` runs in place of the full gate, or why it is the full gate.
 * @param {{ root: string, commit: string, given: string | undefined }} input `given`: the red commit or tree the caller
 *   means; it must be the newest one of this history, which is taken without it
 */
function secondRun({ root, commit, given }) {
  for (const w of repairLimits(process.env).warnings) console.error(`gate:cloud: WARNING ${w}`);
  const timeoutMs = receiptTimeoutMs(process.env).value;
  let basis = redBasis(gitRun, commit, timeoutMs);
  if (basis.tree === null && basis.why === 'shallow') {
    say('--after: this checkout is shallow, reading the rest of the history ...');
    if (tryGit(['fetch', '-q', '--unshallow', 'origin']) !== null) basis = redBasis(gitRun, commit, timeoutMs);
  }
  const { red, reason } = basis;
  if (red === null) return reason;
  if (given && (tryGit(['rev-parse', '--verify', '-q', `${given}^{tree}`]) ?? given) !== red.tree) return `${given} is not the newest red run of this history, ${red.commit.slice(0, 10)} is`;
  const diff = tryGit(['diff', '--name-only', '--no-renames', '-z', red.tree, `${commit}^{tree}`]);
  const paths = diff === null ? null : diff.split('\0').filter(Boolean);
  const underTest = (tryGit(['ls-files', '-z', 'test']) ?? '').split('\0').filter((f) => f.endsWith('.mjs'));
  const nodeTests = underTest.filter((f) => /^test\/(?:[^/]+\/)?[^/]+\.test\.mjs$/.test(f));
  const plan = planRepair({
    red,
    paths,
    contained: tryGit(['merge-base', '--is-ancestor', red.commit, commit]) !== null,
    nodeTests,
    testHelpers: underTest.filter((f) => !f.endsWith('.test.mjs')),
    readSource: (f) => readFileSync(join(root, f), 'utf8'),
    studioAudit: studioAuditFiles(join(root, 'app')),
    exists: (f) => existsSync(join(root, f)),
    nowMs: Date.now(),
    env: process.env,
  });
  if (!plan.ok) return plan.reason;
  return {
    red,
    chain: plan.chain,
    changed: paths?.length ?? 0,
    lines: describePlan(plan, nodeTests.length),
    /** @param {string} name @param {ReadonlyArray<ReadonlyArray<string>>} steps */
    steps: (name, steps) => {
      if (name === 'node' && plan.node !== 'all') return [['test', '--', ...plan.node]];
      if (name === 'studio' && plan.studio !== 'all') {
        const { files, related } = plan.studio;
        return [['run', 'gate:studio', '--', ...files, ...(related.length > 0 ? ['--related', ...related] : [])]];
      }
      return steps;
    },
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const checkOnly = argv.includes('--check');
  const afterAt = argv.indexOf('--after');
  const root = tryGit(['rev-parse', '--show-toplevel']);
  if (!root) return refuse('not inside a git checkout.');
  process.chdir(root);

  // Critic L5: not on the Mac unless asked, and then under the shared gate lock (a re-run of this script inside
  // `pre-push-gate.mjs --with-lock`, which also checks the free disk space).
  const local = localRun({ platform: process.platform, env: process.env });
  if (!local.allow && !checkOnly) return refuse(local.reason);
  if (!local.allow) say(`--check: a real run would be refused here: ${local.reason}`);
  if (local.allow && local.lock && !checkOnly) {
    say('TILL_GATE_CLOUD_LOCAL=1: running under the shared gate lock');
    const here = fileURLToPath(new URL('.', import.meta.url));
    const locked = spawnSync(process.execPath, [join(here, 'pre-push-gate.mjs'), '--with-lock', process.execPath, join(here, 'gate-cloud.mjs'), ...argv], {
      cwd: root,
      stdio: 'inherit',
      env: gitEnv({ TILL_GATE_CLOUD_LOCKED: '1' }),
    });
    return locked.status ?? 1;
  }

  // 1. A clean checkout of a pushed commit.
  const commit = git(['rev-parse', 'HEAD']);
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  if (git(['status', '--porcelain']) !== '') {
    return refuse('the working tree has uncommitted or untracked changes: a receipt names a tree git can name. Commit or clean first.');
  }
  const hidden = hiddenIndexEntries(tryGit(['ls-files', '-v']) ?? '');
  if (hidden.length > 0) {
    return refuse(`${hidden.length} file(s) are marked skip-worktree or assume-unchanged (${hidden.slice(0, 3).join(', ')}${hidden.length > 3 ? ', ...' : ''}): git status cannot vouch for this checkout. Clear the flags first.`);
  }
  tryGit(['fetch', '-q', 'origin']);
  const onOrigin = tryGit(['for-each-ref', '--contains', commit, '--format=%(refname:short)', 'refs/remotes/origin']);
  if (!onOrigin) return refuse(`HEAD ${commit.slice(0, 10)} is on no origin branch: push the commit first, then gate it.`);
  say(`commit ${commit.slice(0, 10)}, tree ${tree.slice(0, 10)}, on ${onOrigin.split('\n')[0]}`);

  // 2. The trial's three conditions: met by setting them up (auto, the default) or refused (check).
  const setupWarning = setupSettings(process.env).warning;
  if (setupWarning) console.error(`gate:cloud: WARNING ${setupWarning}`);
  const checkout = checkoutSetting(process.env);
  if (checkout.warning) console.error(`gate:cloud: WARNING ${checkout.warning}`);
  const uid = process.getuid?.() ?? null;
  const go = onPath('go');
  const plan = planSetup({
    uid,
    env: process.env,
    gitleaks: onPath('gitleaks'),
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    go,
    gopath: go ? output(go, ['env', 'GOPATH']) : null,
  });
  if (plan.problems.length > 0) {
    for (const problem of plan.problems) console.error(`gate:cloud: ${problem}`);
    return refuse(`${plan.problems.length} condition(s) of the cloud gate are not met (D308).`);
  }
  // D322: the second run after a red one, or null with the reason: then the full gate runs.
  const second = afterAt < 0 ? null : secondRun({ root, commit, given: argv[afterAt + 1]?.startsWith('--') ? undefined : argv[afterAt + 1] });
  if (second && typeof second === 'string') say(`--after: the full gate runs, ${second}.`);
  const repair = second && typeof second !== 'string' ? second : null;
  if (repair) {
    say(`--after: the red run of ${repair.red.commit.slice(0, 10)}, ${repair.changed} file(s) changed since`);
    for (const line of repair.lines) say(`  ${line}`);
  }
  const redMode = redSetting(process.env);
  if (redMode.warning) console.error(`gate:cloud: WARNING ${redMode.warning}`);
  const settings = setupSettings(process.env);
  const concurrency = cloudConcurrency(process.env, availableParallelism());
  const web = (process.env.TILL_GATE_CLOUD_WEB ?? '1').trim() !== '0';
  const push = (process.env.TILL_GATE_CLOUD_PUSH ?? '1').trim() !== '0';
  if (checkOnly) {
    if (plan.steps.length === 0) say('setup: nothing to set up, every condition is met');
    for (const step of plan.steps) {
      if (step.step === 'tz') say(`setup: would run the gate with TZ=Europe/Zurich (now ${process.env.TZ ?? 'unset'})`);
      if (step.step === 'gitleaks') say(`setup: would install gitleaks (go install ${step.module}) into ${step.gobin}`);
      if (step.step === 'user') say(`setup: would run the gate as ${step.name} (created once if absent), not as root`);
    }
    say(`--check: would check out ${commit.slice(0, 10)} fresh (${CHECKOUT_SETTING}=${checkout.value}), npm ci in root, app and web,`);
    say(`  run ${repair ? 'the parts above' : 'npm run gate:unlocked'} (test concurrency ${concurrency})${web ? ', the web build and check:aeo' : ''}, then write ${receiptRef(tree)}${push ? ' and push it' : ''}.`);
    return 0;
  }

  const common = resolve(git(['rev-parse', '--git-common-dir']));
  const runs = join(common, 'till-gate-runs');
  mkdirSync(runs, { recursive: true });
  // One log per run (seconds and pid in the name, written fresh): the counts are read back from it.
  const logPath = join(runs, `cloud-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}-${process.pid}-${commit.slice(0, 10)}.log`);
  const log = createWriteStream(logPath, { flags: 'w' });
  say(`log: ${logPath}`);

  // 2a. TZ and gitleaks.
  const setup = setupEnv(process.env, plan.steps, delimiter);
  for (const step of plan.steps) {
    if (step.step === 'tz') say(`setup: TZ=Europe/Zurich for the gate (was ${process.env.TZ ?? 'unset'})`);
    if (step.step !== 'gitleaks') continue;
    mkdirSync(step.gobin, { recursive: true });
    const ok = await run(`setup: go install ${step.module} into ${step.gobin}`, go ?? 'go', ['install', step.module], {
      cwd: root,
      extra: { GOBIN: step.gobin },
      log,
    });
    const found = onPath('gitleaks', setup.PATH ?? process.env.PATH);
    if (!ok || !found) return refuse(`gitleaks could not be installed into ${step.gobin} (${CLOUD_SETUP_SETTING}=check to only check).`);
    say(`setup: gitleaks installed: ${found}, on PATH for the gate`);
  }

  // 2b. Not as root: the gate user.
  /** @type {AsUser} */
  let as = null;
  const userStep = plan.steps.find((s) => s.step === 'user');
  if (userStep && userStep.step === 'user') {
    const user = gateUser(userStep.name);
    if (typeof user === 'string') return refuse(`${user} (${CLOUD_SETUP_SETTING}=check to only check).`);
    as = user;
  }

  // 3. The fresh checkout, in a directory created for the run and owned by the gate user.
  // TILL_GATE_CLOUD_DIR: where that directory is made (default the temp folder). It also holds the run's own temp
  // folder, so a root-only TMPDIR never reaches the gate user.
  const parent = (process.env.TILL_GATE_CLOUD_DIR ?? '').trim() || tmpdir();
  mkdirSync(parent, { recursive: true });
  const base = mkdtempSync(join(parent, 'till-cloud-gate-'));
  undo.push(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(base, 'tmp'));
  mkdirSync(join(base, 'results'));
  if (!giveTo(as, base)) return refuse(`chown of ${base} failed.`);
  const fresh = await freshCheckout({ commit, common, base, as, mode: checkout.value, log, originUrl: tryGit(['remote', 'get-url', 'origin']) });
  if (typeof fresh === 'string') return refuse(fresh);
  const wt = fresh.dir;
  say(`fresh ${fresh.how} of ${commit.slice(0, 10)}: ${wt}`);
  if (hiddenIndexEntries(tryGit(['-c', `safe.directory=${wt}`, '-C', wt, 'ls-files', '-v']) ?? '').length > 0) {
    return refuse('the fresh checkout has skip-worktree or assume-unchanged entries.');
  }

  /** @type {Record<string, string>} */
  const extra = {
    ...setup,
    ...gateHeapEnv(process.env),
    TILL_TEST_CONCURRENCY: concurrency,
    TILL_IN_GATE: '1',
    ...cloudPreflightEnv(process.env),
    // Every failure is wanted, so the guards do not end the node stage early (they run inside it).
    ...(redMode.value === 'all' ? { TILL_GATE_PREFLIGHT: process.env.TILL_GATE_PREFLIGHT ?? '0' } : {}),
    TILL_TEST_RESULT_FILE: join(base, 'results', 'node.json'),
    TILL_STUDIO_RESULT_FILE: join(base, 'results', 'studio.json'),
    ...(as ? { TMPDIR: join(base, 'tmp'), TMP: join(base, 'tmp'), TEMP: join(base, 'tmp') } : {}),
  };
  if (as) {
    // `npm run` exports npm_config_cache=<root home>/.npm, and the session hands its proxy CA to every child under the
    // root home (0700). The gate user gets its own npm cache and a readable copy of each such CA certificate (first real
    // run, 22.12.2026: npm ci EACCES on /root/.npm, exit 243).
    extra.npm_config_cache = join(as.home, '.npm');
    // The copies go into a folder only this process can write: `base` belongs to the gate user, and a privileged write
    // into it could be led elsewhere by a link.
    const caDir = mkdtempSync(join(tmpdir(), 'till-gate-ca-'));
    chmodSync(caDir, 0o755);
    process.on('exit', () => rmSync(caDir, { recursive: true, force: true }));
    for (const key of ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE', 'GIT_SSL_CAINFO']) {
      const from = process.env[key];
      if (!from || !from.startsWith(`${homedir()}/`)) continue;
      const to = join(caDir, `${key}-${basename(from)}`);
      try {
        copyFileSync(from, to, constants.COPYFILE_EXCL);
        chmodSync(to, 0o644);
        extra[key] = to;
      } catch {
        // not a readable file: leave the variable as it was
      }
    }
  }
  if (as) {
    const probe = await run('setup: node for the gate user', 'node', ['--version'], { cwd: wt, extra, log, as });
    if (!probe) return refuse(`${as.user} cannot run node from PATH (${extra.PATH ?? process.env.PATH}): install Node where every user can read it.`);
  }
  for (const dir of ['.', 'app', 'web']) {
    const ok = await run(`npm ci (${dir === '.' ? 'root' : dir})`, 'npm', ['ci', '--no-audit', '--no-fund'], { cwd: join(wt, dir), extra, log, as });
    if (!ok) return refuse(`npm ci failed in ${dir} of the fresh checkout.`);
  }

  // 4. The gate, in the fresh checkout.
  const startedAt = new Date();
  /** @type {Record<import('./lib/red-run.mjs').StageName, import('./lib/red-run.mjs').StageState>} */
  const stages = { typecheck: 'unknown', style: 'unknown', node: 'unknown', studio: 'unknown', web: 'unknown' };
  /** @type {{ node: string[], studio: string[] }} */
  const failed = { node: [], studio: [] };
  let ok = true;
  for (const { name, steps } of STAGES) {
    if (name === 'web' && !web) continue;
    if (!ok && redMode.value === 'stop') break;
    let passed = true;
    for (const step of repair ? repair.steps(name, steps) : steps) {
      const args = [...step];
      passed = (await run(args[0] === 'run' ? args.slice(1).join(' ').slice(0, 120) : 'npm test', 'npm', args, { cwd: wt, extra, log, as })) && passed;
      if (!passed) break;
    }
    if (name === 'node' || name === 'studio') {
      const r = stageResult(passed, readJson(join(base, 'results', `${name}.json`)));
      stages[name] = r.state;
      failed[name] = r.failed;
    } else stages[name] = passed ? 'ok' : 'failed';
    ok = ok && passed;
  }
  const finishedAt = new Date();
  const durationSec = Math.round((finishedAt.getTime() - startedAt.getTime()) / 1000);
  await new Promise((done) => log.end(done));
  // The git identity when one is configured, else a fixed one (a fresh cloud user often has none).
  /** @type {Record<string, string>} */
  const identEnv = tryGit(['var', 'GIT_COMMITTER_IDENT'])
    ? {}
    : { GIT_AUTHOR_NAME: 'till gate:cloud', GIT_AUTHOR_EMAIL: 'gate-cloud@tillbooks.invalid', GIT_COMMITTER_NAME: 'till gate:cloud', GIT_COMMITTER_EMAIL: 'gate-cloud@tillbooks.invalid' };
  if (!ok) {
    say(`RED: ${STAGES.map(({ name }) => `${name} ${stages[name]}`).join(', ')}`);
    for (const f of [...failed.node, ...failed.studio.map((x) => `app/${x}`)]) say(`RED: ${f}`);
  }
  let left = false;
  if (!ok && push && redMode.value === 'all') {
    const at = { startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(), durationSec };
    const chain = repair?.chain ?? { fullTree: tree, fullCommit: commit, fullAt: at.startedAt, steps: 0 };
    const sent = publishRed(gitRun, { version: RED_VERSION, tree, commit, ...at, stages, ...failed, chain }, identEnv);
    if (sent.pushed) say(`result pushed: ${sent.ref.slice('refs/heads/'.length)}. After the fix: npm run gate:cloud -- --after ${commit.slice(0, 10)}`);
    else say(`WARNING the result could not be pushed (${sent.stderr.split('\n').filter(Boolean).slice(-1)[0] ?? 'no reason given'})`);
    left = sent.pushed;
  }
  // An older result may still be on origin: `--after` would rest on that one and not know what failed here.
  if (!ok && !left) say('this red run left no result: after the fix, run npm run gate:cloud WITHOUT --after.');
  if (!ok) return refuse(`the gate failed after ${formatDuration(durationSec)}. Log: ${logPath}`);

  // 5. The receipt, only for the tree that was tested: the fresh checkout is still at the commit and clean.
  const safe = ['-c', `safe.directory=${wt}`];
  if (tryGit([...safe, '-C', wt, 'rev-parse', 'HEAD']) !== commit || tryGit([...safe, '-C', wt, 'status', '--porcelain']) !== '') {
    return refuse('the fresh checkout moved or changed while the gate ran, so the green run cannot be tied to one tree.');
  }
  undoAll();
  const logText = readFileSync(logPath, 'utf8');
  const counts = parseCounts(logText);
  if ((process.env.TILL_GATE_CLOUD_BACKSTOP ?? '1').trim() !== '0') {
    const problems = countsBackstop(counts, logText);
    if (problems.length > 0) return refuse(`the gate exited 0, but ${problems.join('; ')} (critic L6 backstop). Log: ${logPath}`);
  }
  const receipt = buildReceipt({
    commit,
    tree,
    kinds: web ? ['gate', 'web'] : ['gate'],
    node: process.version,
    host: {
      platform: platform(),
      release: release(),
      arch: arch(),
      cpus: availableParallelism(),
      cpuModel: cpus()[0]?.model ?? '?',
      memoryGb: Math.round(totalmem() / 2 ** 30),
      hostname: hostname(),
      user: as ? as.user : userInfo().username,
      sessionUid: uid,
    },
    settings: {
      TZ: extra.TZ ?? process.env.TZ ?? '',
      TILL_TEST_CONCURRENCY: concurrency,
      TILL_GATE_PREFLIGHT_STUDIO_RELATED: extra.TILL_GATE_PREFLIGHT_STUDIO_RELATED,
      gitleaks: output('gitleaks', ['version'], setup.PATH ? { PATH: setup.PATH } : {}) ?? '',
      setup: plan.steps.map((s) => s.step).join(',') || 'none',
      setupMode: settings.mode,
      checkout: fresh.how,
    },
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationSec,
    counts,
    ...(repair
      ? { after: { tree: repair.red.tree, commit: repair.red.commit, ...repair.chain, changedFiles: repair.changed, ran: repair.lines } }
      : {}),
  });
  const ref = receiptRef(tree);
  // The tagger: the git identity when one is configured, else a fixed one (a fresh cloud user often has none).
  const ident = tryGit(['var', 'GIT_COMMITTER_IDENT']) ?? `till gate:cloud <gate-cloud@tillbooks.invalid> ${Math.floor(Date.now() / 1000)} +0000`;
  const made = spawnSync('git', ['mktag'], { env: gitEnv(), input: receiptTagText({ commit, ident, receipt }), encoding: 'utf8' });
  if (made.status !== 0) return refuse(`git mktag failed: ${made.stderr.trim()}`);
  const tag = made.stdout.trim();
  git(['update-ref', ref, tag]);
  say(`receipt written: ${ref} (tag ${tag.slice(0, 10)}, ${formatDuration(durationSec)}, node ${JSON.stringify(receipt.counts.node)}, studio ${JSON.stringify(receipt.counts.studio)})`);
  if (!push) {
    say(`TILL_GATE_CLOUD_PUSH=0: not pushed. Push it with: git push origin +${ref}:${ref}`);
    return 0;
  }
  const carrier = carrierSetting(process.env);
  if (carrier.warning) say(`WARNING ${carrier.warning}`);
  const published = publishReceipt(gitRun, { carrier: carrier.value, tree, makeCommit: () => writeReceiptCommit(gitRun, receipt, identEnv) });
  for (const r of published.refused) say(`origin refused ${r.ref}: ${r.stderr.split('\n').filter(Boolean).slice(-1)[0] ?? 'no reason given'}`);
  if (published.pushed === null) {
    console.error('gate:cloud: the gate is GREEN and the receipt is written locally, but no carrier could be pushed.');
    console.error(`gate:cloud: push it as a user that can push: git -C ${root} push origin +${ref}:${ref}`);
    return 3;
  }
  say(`receipt pushed: ${published.ref}${published.pushed === 'branch' ? ' (the receipt branch)' : ''}. A push of tree ${tree.slice(0, 10)} to develop now skips the local long suite.`);
  const keep = keepDaysSetting(process.env);
  if (keep.warning) say(`WARNING ${keep.warning}`);
  const pruned = pruneReceipts(gitRun, { keepDays: keep.value, keepTree: tree, nowSec: Math.floor(Date.now() / 1000), timeoutMs: receiptTimeoutMs(process.env).value });
  if (pruned.skipped) say(`old receipts kept: ${pruned.skipped}.`);
  else say(`old receipts: ${pruned.removed.length} deleted, ${pruned.kept} kept (older than ${keep.value} days go).`);
  for (const ref of pruned.failed) say(`WARNING origin did not delete ${ref}; it stays until the next prune.`);
  return 0;
}

/**
 * `git` for `./lib/receipt-git.mjs`, in the session's checkout (root keeps the push), stdin and extra env when given.
 * @type {import('./lib/receipt-git.mjs').GitRun}
 */
function gitRun(args, opts = {}) {
  const r = spawnSync('git', args, {
    env: gitEnv(opts.env ?? {}),
    encoding: 'utf8',
    input: opts.input,
    // The history of a full clone passes Node's default of 1 MiB (critic r2 of the second run, S1).
    maxBuffer: 64 * 1024 * 1024,
    stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    ...(opts.timeout ? { timeout: opts.timeout, killSignal: 'SIGKILL' } : {}),
  });
  if (r.stderr && args[0] === 'push') process.stderr.write(r.stderr);
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

process.exitCode = await main();
