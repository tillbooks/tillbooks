// Critic r1 of "land first, gate after" (D322), branch claude/land-then-gate-c at 3b6918b01. Probes by a NON-author:
// what can now reach staging, main or refs/till/develop-green that could not before. The REAL hook runs in throwaway
// repositories with stand-ins for npm, npx and osascript, and a stand-in suite runner that only logs its call. A probe
// named by a finding's id states the behaviour that should hold: all twelve failed at 3b6918b01, were fixed forward on
// 22.12.2026 and run since.
// Report: docs/planning/critics/land-then-gate-critic-r1.md. Offline; every name, date and sha is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEMP_REPO_GIT, cleanGitEnv } from '../lib/git-env.mjs';
import { buildReceipt, receiptBranchRef } from '../../scripts/lib/cloud-receipt.mjs';
import { writeReceiptCommit } from '../../scripts/lib/receipt-git.mjs';
import { selectTests } from '../../scripts/lib/push-gate.mjs';

const HOOK = fileURLToPath(new URL('../../scripts/pre-push-gate.mjs', import.meta.url));
const ZERO = '0'.repeat(40);
/** The receipt alone decides: no platform suites on this machine. */
const TRUST = { TILL_GATE_CLOUD_RECEIPT_GREEN: 'trust', TILL_GATE_CLOUD_RECEIPT_PLATFORM: 'any' };

/** @param {import('node:test').TestContext} t */
function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-ltg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'calls.log');
  writeFileSync(log, '');
  // `npm run gate` fails here (a full lane therefore always ends blocked), every other npm call passes.
  // With a `push-now` file it first lands that commit on develop: a push that arrives while the local part runs.
  const pushNow = `if [ -f "${dir}/push-now" ]; then git push -q origin "$(cat "${dir}/push-now")":refs/heads/develop && rm "${dir}/push-now"; fi`;
  const npm = `echo "npm $*" >> "${log}"\n${pushNow}\ncase "$*" in "run gate") exit 1;; esac\n[ -f "${dir}/npm-red" ] && exit 1\nexit 0`;
  for (const [name, body] of [['osascript', 'exit 0'], ['npm', npm], ['npx', `echo "npx $*" >> "${log}"\nexit 0`]]) {
    writeFileSync(join(bin, name ?? ''), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name ?? ''), 0o755);
  }
  /** @type {Record<string, string>} */
  const cleared = {};
  for (const key of Object.keys(process.env)) if (key.startsWith('TILL_GATE_') || key.startsWith('TILL_TEST_')) cleared[key] = '';
  const base = { ...TEMP_REPO_GIT, ...cleared, TILL_GATE_MIN_FREE_GB: '0', PATH: `${bin}:${process.env.PATH ?? ''}` };
  /** @param {string} cwd @returns {import('../../scripts/lib/receipt-git.mjs').GitRun} */
  const runIn = (cwd) => (args, opts = {}) => {
    const r = spawnSync('git', args, { cwd, input: opts.input, encoding: 'utf8', env: cleanGitEnv({ ...base, ...(opts.env ?? {}) }) });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const origin = join(dir, 'origin.git');
  assert.equal(runIn(dir)(['init', '-q', '--bare', origin]).status, 0);
  const at = join(dir, 'machine');
  assert.equal(runIn(dir)(['clone', '-q', origin, at]).status, 0);
  const run = runIn(at);
  const git = (/** @type {string[]} */ ...args) => {
    const r = run(args);
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const put = (/** @type {string} */ path, /** @type {string} */ text) => {
    mkdirSync(dirname(join(at, path)), { recursive: true });
    writeFileSync(join(at, path), text);
  };
  // The suite runner of the throwaway tree: logs which suites it was given, fails when the world says so.
  put('scripts/run-node-tests.mjs', [
    "import { appendFileSync, existsSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(log)}, 'suites ' + process.argv.slice(2).join(' ') + '\\n');`,
    `process.exit(existsSync(${JSON.stringify(join(dir, 'suites-red'))}) ? 1 : 0);`, '',
  ].join('\n'));
  put('test/style/style.test.mjs', '// the convention suite of the throwaway tree\n');
  // Joined so that this file is not itself taken for a platform-conditional suite.
  put('test/probe.test.mjs', `if (${['process', 'platform'].join('.')} === 'probeos') throw new Error('never');\n`);
  const commit = (/** @type {string} */ name, /** @type {string} */ path = `src/${name}.ts`) => {
    put(path, `export const ${name} = 1;\n`);
    git('add', '.');
    git('commit', '-q', '-m', `feat(probe): ${name}`);
    return git('rev-parse', 'HEAD');
  };
  const push = (/** @type {string} */ sha, /** @type {string} */ ref = 'develop') => git('push', '-q', '-f', 'origin', `${sha}:refs/heads/${ref}`);
  const land = (/** @type {string} */ name, /** @type {string | undefined} */ path = undefined) => {
    const sha = commit(name, path);
    push(sha);
    git('fetch', '-q', 'origin');
    return sha;
  };
  /** A receipt branch on origin. @param {string} sha @param {Record<string, unknown>} [over] */
  const receipt = (sha, over = {}) => {
    const tree = git('rev-parse', `${sha}^{tree}`);
    const r = { ...buildReceipt({
      commit: sha, tree, kinds: ['gate', 'web'], node: 'v22.0.0', host: { platform: 'probeos', cpus: 2 }, settings: {},
      startedAt: '2026-12-20T01:00:00.000Z', finishedAt: '2026-12-20T02:00:00.000Z',
      counts: { node: { tests: 3, pass: 3 }, nodeRuns: 1, studio: null },
    }), ...over };
    const made = run(['commit-tree', tree, '-p', sha, '-F', '-'], { input: `till gate receipt v1\n\n${JSON.stringify(r)}\n` });
    const written = Object.keys(over).length === 0 ? writeReceiptCommit(run, r) : made.stdout.trim();
    git('push', '-q', '-f', 'origin', `${written}:${receiptBranchRef(tree)}`);
  };
  /** @param {string[]} args @param {Record<string, string>} [env] @param {string} [input] */
  const hook = (args, env = {}, input = '') => {
    writeFileSync(log, '');
    const r = spawnSync(process.execPath, [HOOK, ...args], { cwd: at, encoding: 'utf8', input, env: cleanGitEnv({ ...base, ...env }), timeout: 60_000 });
    return { code: r.status, out: `${r.stdout}${r.stderr}`, calls: readFileSync(log, 'utf8') };
  };
  const settle = (/** @type {Record<string, string>} */ env = {}) => hook(['--settle'], env);
  const green = () => run(['rev-parse', '--verify', '-q', 'refs/till/develop-green']).stdout.trim();
  const setGreen = (/** @type {string} */ sha) => git('update-ref', 'refs/till/develop-green', sha);
  const contains = (/** @type {string} */ older, /** @type {string} */ newer) => run(['merge-base', '--is-ancestor', older, newer]).status === 0;
  const state = () => JSON.parse(readFileSync(join(at, '.git', 'till-gate-status.json'), 'utf8'));
  const cache = (/** @type {string} */ sha, /** @type {string[]} */ ...kinds) => {
    for (const k of kinds) appendFileSync(join(at, '.git', 'till-gate-green'), `${git('rev-parse', `${sha}^{tree}`)} ${k} 2026-12-20T00:00:00.000Z\n`);
  };
  const flag = (/** @type {'suites-red' | 'npm-red'} */ name) => writeFileSync(join(dir, name), '');
  const locked = () => existsSync(join(at, '.git', 'till-gate.lock'));
  return { dir, at, origin, run, git, put, commit, push, land, receipt, hook, settle, green, setGreen, contains, state, cache, flag, locked };
}

/** One line git writes to the hook's stdin. */
const line = (/** @type {string} */ sha, /** @type {string} */ ref, /** @type {string} */ remote) => `refs/heads/x ${sha} refs/heads/${ref} ${remote}\n`;

// ---- 1. staging and main ---------------------------------------------------------------------------------------------

test('staging and main run their full gate under every default and every mistyped setting, with a receipt branch and a "fast" cache line present', (t) => {
  const w = world(t);
  const old = w.land('base');
  const tip = w.land('work');
  w.receipt(tip);
  w.cache(tip, 'fast');
  /** @type {Array<Record<string, string>>} */
  const settings = [
    {},
    { TILL_GATE_DEVELOP: 'after' }, { TILL_GATE_DEVELOP: 'afterr' }, { TILL_GATE_DEVELOP_FULL: 'cloud' }, { TILL_GATE_DEVELOP_FULL: 'clowd' },
    { TILL_GATE_CLOUD_RECEIPT_BRANCH: 'accept' }, { TILL_GATE_CLOUD_RECEIPT_PROMOTION: 'accept' },
    { TILL_GATE_CLOUD_RECEIPT_PROMOTION: 'acept', TILL_GATE_CLOUD_RECEIPT_BRANCH: 'accept' },
    { TILL_GATE_CLOUD_RECEIPT_PROMOTION: 'accept', TILL_GATE_CLOUD_RECEIPT_BRANCH: 'acept' },
    { TILL_GATE_CLOUD_RECEIPT_PROMOTION: 'accept', TILL_GATE_CLOUD_RECEIPT_BRANCH: 'accept', TILL_GATE_CLOUD_RECEIPT: 'yes' },
  ];
  for (const env of settings) {
    for (const ref of ['staging', 'main']) {
      const r = w.hook([], env, line(tip, ref, old));
      assert.match(r.calls, /^npm run gate$/m, `${ref} ${JSON.stringify(env)}: ${r.out}`);
      assert.equal(r.code, 1, 'the stand-in gate is red, so the push is blocked');
    }
  }
  // Positive control: only the two explicit accepts together let the branch stand in, as before D322.
  const both = w.hook(['--plan', '--ref', 'main', '--from', old], { TILL_GATE_CLOUD_RECEIPT_PROMOTION: 'accept', TILL_GATE_CLOUD_RECEIPT_BRANCH: 'accept' });
  assert.match(both.out, /the cloud receipt replaces the long suite/);
});

test('develop and main in one push, in either order: one full gate, no cache line and no receipt branch spares it', (t) => {
  const w = world(t);
  const old = w.land('base');
  const tip = w.land('work');
  w.receipt(tip);
  w.cache(tip, 'fast');
  for (const lines of [line(tip, 'develop', old) + line(tip, 'main', old), line(tip, 'main', old) + line(tip, 'develop', old)]) {
    for (const env of [{}, { TILL_GATE_CLOUD_RECEIPT_BRANCH: 'accept' }, { TILL_GATE_CLOUD_RECEIPT_PROMOTION: 'accept' }]) {
      const r = w.hook([], env, lines);
      assert.match(r.out, /FULL lane/);
      assert.match(r.calls, /^npm run gate$/m, r.out);
      assert.equal(r.code, 1);
    }
  }
});

// L4. A staging or main ref that origin does not have (deleted and made again) is compared with origin/develop: pushing
// develop's own tip there changes "nothing", so no lane runs. The hook always did that; under D136 the engine on develop
// had passed a full gate by then, under D322 nothing has.
test('a staging ref created anew at develop\'s tip still runs the full gate', (t) => {
  const w = world(t);
  w.land('base');
  const tip = w.land('ungated');
  const r = w.hook([], {}, line(tip, 'staging', ZERO));
  assert.match(r.calls, /^npm run gate$/m, `exit ${r.code}, no gate ran: ${r.out || '(no output)'}`);
});

// ---- 2. develop-green ------------------------------------------------------------------------------------------------

/**
 * How trains land here (e1023b843, 13414d5fd, 6b688303d on 21.12.2026): develop is merged INTO the branch, and the
 * branch lands as a fast-forward. The first-parent line from the new tip is then the BRANCH's line; develop's own tip
 * from before the landing is a second parent.
 * @param {ReturnType<typeof world>} w
 */
function trainLanding(w) {
  const fork = w.land('fork');
  const onBranch = w.commit('branchwork');
  w.git('checkout', '-q', '--detach', fork);
  const developTip = w.land('developwork');
  w.git('checkout', '-q', '--detach', onBranch);
  w.git('merge', '-q', '--no-ff', '-m', 'Merge origin/develop into claude/probe-train', developTip);
  const landed = w.git('rev-parse', 'HEAD');
  w.push(landed);
  w.git('fetch', '-q', 'origin');
  return { fork, onBranch, developTip, landed };
}

// H1. develop-green stands on develop's old tip. The branch commit from before the merge has a receipt (somebody ran
// gate:cloud on the branch). `green..tip --first-parent` lists that commit, although it does not contain develop-green:
// the ref moves sideways to a version WITHOUT work that was green and may already run on the real books.
test('develop-green never moves to a commit that does not contain it (a train that merged develop into itself)', (t) => {
  const w = world(t);
  const { onBranch, developTip } = trainLanding(w);
  w.setGreen(developTip);
  w.receipt(onBranch);
  const r = w.settle(TRUST);
  assert.ok(w.contains(developTip, w.green()), `develop-green left ${developTip.slice(0, 9)} for ${w.green().slice(0, 9)}, which lacks it:\n${r.out}`);
});

test('H1 needs no loosened setting: with the platform suites green here, the defaults move it too', (t) => {
  const w = world(t);
  const { onBranch, developTip } = trainLanding(w);
  w.setGreen(developTip);
  w.receipt(onBranch);
  const r = w.settle();
  assert.ok(w.contains(developTip, w.green()), `develop-green left ${developTip.slice(0, 9)} for ${w.green().slice(0, 9)} after: ${r.calls}`);
});

// M1. The same landing hides last night's receipt: the night tested develop's tip, which is now a second parent.
test('last night\'s receipt still counts after a train that merged develop into itself landed', (t) => {
  const w = world(t);
  const { fork, developTip } = trainLanding(w);
  w.setGreen(fork);
  w.receipt(developTip);
  const r = w.settle(TRUST);
  assert.equal(w.green(), developTip, r.out);
});

test('a receipt that is red, names another tree, or names another commit never moves develop-green', (t) => {
  const w = world(t);
  const base = w.land('base');
  w.setGreen(base);
  const night = w.land('night');
  w.land('morning');
  for (const over of [{ exitCode: 1 }, { tree: 'a'.repeat(40) }, { commit: 'b'.repeat(40) }, { commit: base }, { kinds: ['web'] }]) {
    w.receipt(night, over);
    const r = w.settle(TRUST);
    assert.equal(w.green(), base, `${JSON.stringify(over)}: ${r.out}`);
  }
  // Sanity: the honest one for the same commit does.
  w.receipt(night);
  w.settle(TRUST);
  assert.equal(w.green(), night);
});

test('a receipt for a commit that never landed moves nothing', (t) => {
  const w = world(t);
  const base = w.land('base');
  w.setGreen(base);
  const off = w.commit('offdevelop');
  w.receipt(off);
  w.settle(TRUST);
  assert.equal(w.green(), base);
});

test('after a force-pushed develop, green moves only to a commit of the new line, and never on no receipt', (t) => {
  const w = world(t);
  const base = w.land('base');
  const dropped = w.land('dropped');
  w.setGreen(dropped);
  w.receipt(dropped);
  w.git('checkout', '-q', '--detach', base);
  const fresh = w.land('fresh');
  w.settle(TRUST);
  assert.equal(w.green(), dropped, 'the receipt of the dropped commit is not used, the ref stays');
  w.receipt(fresh);
  w.settle(TRUST);
  assert.equal(w.green(), fresh);
});

// L1. The newest commit with a receipt REF wins before anybody reads the receipt: one unusable branch (any cloud session
// may push it) hides the good receipt of an older commit. Fails closed.
test('an unusable receipt on a newer commit does not hide last night\'s good one', (t) => {
  const w = world(t);
  w.setGreen(w.land('base'));
  const night = w.land('night');
  w.receipt(night);
  w.receipt(w.land('morning'), { exitCode: 1 });
  const r = w.settle(TRUST);
  assert.equal(w.green(), night, r.out);
});

// L2. Green for an OLDER commit replaces the RED verdict of a newer one, so the next push no longer warns.
test('a receipt for an older commit does not wipe the red verdict of a newer one', (t) => {
  const w = world(t);
  w.setGreen(w.land('base'));
  const night = w.land('night');
  const bad = w.land('bad');
  // The tip was judged red here (TILL_GATE_DEVELOP_FULL=local, or the regime before D322).
  w.settle({ TILL_GATE_DEVELOP_FULL: 'local' });
  assert.equal(w.state().state, 'red');
  assert.equal(w.state().sha, bad);
  w.receipt(night);
  w.settle(TRUST);
  assert.equal(w.green(), night);
  const plan = w.hook(['--plan', '--from', night]);
  assert.match(plan.out, /RED/, 'the next push still warns that the newer commit is red');
});

test('platform suites red, or a build that fails, never move develop-green; both read RED', (t) => {
  for (const name of /** @type {const} */ (['suites-red', 'npm-red'])) {
    const w = world(t);
    const base = w.land('base');
    w.setGreen(base);
    const night = w.land('night');
    w.receipt(night);
    w.flag(name);
    const r = w.settle();
    assert.equal(w.green(), base, `${name}: ${r.out}`);
    assert.equal(w.state().state, 'red');
    assert.equal(w.locked(), false, 'the lock is released');
  }
});

test('develop-green never goes back to an older commit that has a receipt', (t) => {
  const w = world(t);
  w.land('base');
  const night = w.land('night');
  w.receipt(night);
  const newer = w.land('newer');
  w.setGreen(newer);
  w.settle(TRUST);
  assert.equal(w.green(), newer, 'green stands on the tip');
  w.land('tip');
  w.settle(TRUST);
  assert.equal(w.green(), newer, 'green stands below the tip');
});

test('a push that lands while gate:settle runs its suites is not covered by that verdict', (t) => {
  const w = world(t);
  w.setGreen(w.land('base'));
  const night = w.land('night');
  w.receipt(night);
  const during = w.commit('during');
  writeFileSync(join(w.dir, 'push-now'), during);
  const r = w.settle();
  assert.equal(w.green(), night, r.out);
  assert.equal(w.git('rev-parse', 'origin/develop'), during, 'the push did land meanwhile');
});

// ---- 3. gate:settle --------------------------------------------------------------------------------------------------

test('gate:settle refuses a nearly full disk as "not tested", like the background job', (t) => {
  const w = world(t);
  const base = w.land('base');
  w.setGreen(base);
  w.receipt(w.land('night'));
  const r = w.settle({ TILL_GATE_MIN_FREE_GB: '9999999' });
  assert.equal(w.green(), base, r.out);
  assert.equal(w.state().state, 'untested');
});

test('gate:settle waits for the gate lock another live process holds', (t) => {
  const w = world(t);
  w.setGreen(w.land('base'));
  w.receipt(w.land('night'));
  mkdirSync(join(w.at, '.git', 'till-gate.lock'));
  writeFileSync(join(w.at, '.git', 'till-gate.lock', 'owner'), JSON.stringify({ pid: process.pid, label: 'probe gate', at: 'now' }));
  const r = spawnSync(process.execPath, [HOOK, '--settle'], { cwd: w.at, encoding: 'utf8', timeout: 4000, killSignal: 'SIGKILL', env: cleanGitEnv({ ...TEMP_REPO_GIT, TILL_GATE_MIN_FREE_GB: '0' }) });
  assert.match(r.stdout, /waiting for the gate lock \(probe gate/);
});

// M2. CLAUDE.md: "run it before a Nomadik upgrade". It returns status()'s 0 whatever background() found.
test('gate:settle exits non-zero when the platform suites are red', (t) => {
  const w = world(t);
  w.setGreen(w.land('base'));
  w.receipt(w.land('night'));
  w.flag('suites-red');
  const r = w.settle();
  assert.match(r.out, /last background gate: RED/);
  assert.notEqual(r.code, 0);
});

test('gate:settle offline says that origin could not be asked, not that it waits for the night', (t) => {
  const w = world(t);
  w.setGreen(w.land('base'));
  w.receipt(w.land('night'));
  w.git('remote', 'set-url', 'origin', join(w.dir, 'gone.git'));
  const r = w.settle();
  assert.notEqual(r.code, 0, 'exit 0 offline');
  assert.doesNotMatch(r.out, /background gate: waits for the nightly/, r.out);
});

// L3. When develop-green already stands on the tip, settle runs the platform suites again, and one flaky suite turns a
// commit that is green RED (the ref stays). "Nothing to take over" should be said, not re-tested.
test('gate:settle does nothing when develop-green already stands on the tip', (t) => {
  const w = world(t);
  w.land('base');
  const night = w.land('night');
  w.receipt(night);
  w.settle();
  assert.equal(w.green(), night);
  const again = w.settle();
  assert.doesNotMatch(again.calls, /^suites /m, again.out);
});

// ---- 4. unknown change sets and the two ways back ----------------------------------------------------------------------

test('an unknown change set is still full on develop; `before` (and a typo) makes an engine change wait again', (t) => {
  const w = world(t);
  const old = w.land('base');
  const tip = w.land('work');
  for (const [env, remote] of /** @type {Array<[Record<string, string>, string]>} */ ([
    [{}, 'c'.repeat(40)], [{ TILL_GATE_DEVELOP: 'before' }, old], [{ TILL_GATE_DEVELOP: 'befor' }, old],
  ])) {
    const r = w.hook([], env, line(tip, 'develop', remote));
    assert.match(r.calls, /^npm run gate$/m, `${JSON.stringify(env)}: ${r.out}`);
    assert.equal(r.code, 1);
  }
});

test('`before` waits for the full gate, but a receipt branch now spares it unless TILL_GATE_CLOUD_RECEIPT_BRANCH=ignore is set too', (t) => {
  const w = world(t);
  const old = w.land('base');
  w.receipt(w.land('work'));
  const plan = (/** @type {Record<string, string>} */ env) => w.hook(['--plan', '--from', old], { TILL_GATE_DEVELOP: 'before', ...env }).out;
  assert.match(plan({}), /the cloud receipt replaces the long suite/);
  assert.match(plan({ TILL_GATE_CLOUD_RECEIPT_BRANCH: 'ignore' }), /would run: npm run gate/);
});

test('TILL_GATE_DEVELOP_FULL=local (and a typo) runs the full gate on this machine again', (t) => {
  for (const value of ['local', 'locl']) {
    const w = world(t);
    w.setGreen(w.land('base'));
    w.land('work');
    const r = w.settle({ TILL_GATE_DEVELOP_FULL: value });
    assert.match(r.calls, /^npm run gate$/m, `${value}: ${r.out}`);
    assert.equal(w.state().state, 'red');
  }
});

// M3. D308, CLAUDE.md and the hook's own line promise that `ignore` "always gates locally". Under D322 it gates nowhere:
// the push takes the fast lane, the receipt is refused, and the background job then waits for a receipt it would refuse.
test('TILL_GATE_CLOUD_RECEIPT=ignore still gets develop a full gate on this machine', (t) => {
  const w = world(t);
  w.setGreen(w.land('base'));
  w.receipt(w.land('work'));
  const r = w.settle({ TILL_GATE_CLOUD_RECEIPT: 'ignore' });
  assert.match(r.out, /the long suite runs locally/);
  assert.match(r.calls, /^npm run gate$/m, r.out);
});

// M4. A fast lane depends on what changed since its base, its cache line only on the tree. Before D322 an engine change
// needed `gate` and `web`; now a `fast` line written for a docs-only range of the same tree clears the engine change.
test('a fast lane that passed for a docs-only range does not clear an engine change of the same tree', (t) => {
  const w = world(t);
  const base = w.land('base');
  const engine = w.commit('engine', 'src/core/ledger/probe.ts');
  const docs = w.commit('docs', 'docs/probe.md');
  assert.equal(w.hook(['--plan', '--run', '--from', engine, '--to', docs]).code, 0);
  const r = w.hook(['--plan', '--run', '--from', base, '--to', docs]);
  assert.match(r.calls, /^suites /m, `no suite ran for the engine change: ${r.out}`);
});

test('without that line the engine change runs its suites (control for M4)', (t) => {
  const w = world(t);
  const base = w.land('base');
  w.commit('engine', 'src/core/ledger/probe.ts');
  const docs = w.commit('docs', 'docs/probe.md');
  assert.match(w.hook(['--plan', '--run', '--from', base, '--to', docs]).calls, /^suites /m);
});

// ---- 5. the suite picker, over the real tree --------------------------------------------------------------------------

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** @type {Map<string, string>} */
const sources = new Map();
const read = (/** @type {string} */ file) => {
  const text = sources.get(file) ?? readFileSync(join(ROOT, file), 'utf8');
  sources.set(file, text);
  return text;
};
const suites = readdirSync(join(ROOT, 'test'), { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? readdirSync(join(ROOT, 'test', e.name)).filter((n) => n.endsWith('.test.mjs')).map((n) => `test/${e.name}/${n}`)
    : e.name.endsWith('.test.mjs') ? [`test/${e.name}`] : []);

test('every suite that itself imports a changed engine module is picked (a sample over the engine)', () => {
  const modules = readdirSync(join(ROOT, 'src'), { recursive: true }).map(String).filter((f) => f.endsWith('.ts')).sort().filter((_, i) => i % 40 === 0);
  assert.ok(modules.length >= 25);
  for (const module of modules) {
    const picked = new Set(selectTests([`src/${module}`], suites, read));
    const spelled = `dist/${module.replace(/\.ts$/, '.js')}'`;
    const missed = suites.filter((f) => !picked.has(f) && read(f).split('\n').some((l) => /^\s*(import|\} from|const .*import\()/.test(l) && l.includes(spelled)));
    assert.deepEqual(missed, [], `src/${module}`);
  }
});

// M5. An area whose suites live under another name picks none of them: src/core/group -> test/konzern/, and a store
// migration does not pick the suite that opens a book of the previous release.
test('the consolidation engine picks the Konzern suites, a store migration the previous-release book', () => {
  const konzern = suites.filter((f) => f.startsWith('test/konzern/'));
  const picked = selectTests(['src/core/group/reader.ts'], suites, read).filter((f) => konzern.includes(f));
  const upgrade = selectTests(['src/core/store/migrations.ts'], suites, read).includes('test/upgrade/previous-release-book.test.mjs');
  assert.deepEqual({ konzern: picked.length, upgrade }, { konzern: konzern.length, upgrade: true });
});
