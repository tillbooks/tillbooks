// Critic r2 of "land first, gate after" (D322), branch claude/land-then-gate-c at 25e392c95. Probes by a NON-author:
// do the fixes of r1 hold, and did one open something new? Same method as critic-land-then-gate-r1.test.mjs: the REAL
// hook in throwaway repositories with stand-ins. A probe that shows a defect carries `{ todo: '<id>' }`.
// Report: docs/planning/critics/land-then-gate-critic-r2.md. Offline; every name, date and sha is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEMP_REPO_GIT, cleanGitEnv } from '../lib/git-env.mjs';
import { buildReceipt, receiptBranchRef } from '../../scripts/lib/cloud-receipt.mjs';
import { writeReceiptCommit } from '../../scripts/lib/receipt-git.mjs';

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

// ---- nightlyReceipt --------------------------------------------------------------------------------------------------

test('random histories: green moves only to a commit of develop that contains it, and moves whenever such a receipt exists', (t) => {
  const w = world(t);
  let seed = 20261222;
  const rand = (/** @type {number} */ n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
  };
  let moved = 0;
  let stayed = 0;
  for (let round = 0; round < 24; round += 1) {
    // Commits with one or two random parents: trains in both directions, criss-cross merges, branches off old commits.
    /** @type {string[]} */
    const all = [];
    const node = (/** @type {string[]} */ parents) => {
      const blob = w.run(['hash-object', '-w', '--stdin'], { input: `${round}-${all.length}\n` }).stdout.trim();
      const tree = w.run(['mktree'], { input: `100644 blob ${blob}\tprobe.txt\n` }).stdout.trim();
      const sha = w.git('commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', `node ${all.length}`);
      all.push(sha);
      return sha;
    };
    node([]);
    for (let i = 1; i < 12; i += 1) {
      const a = all[Math.max(0, all.length - 1 - rand(4))] ?? '';
      const b = all[rand(all.length)] ?? '';
      node(a === b || rand(2) === 0 ? [a] : [a, b]);
    }
    const tip = all[all.length - 1] ?? '';
    w.push(tip);
    const before = all.filter((c) => c !== tip && w.contains(c, tip));
    const from = before[rand(before.length)] ?? tip;
    w.setGreen(from);
    const tested = all.filter(() => rand(4) === 0);
    for (const c of tested) w.receipt(c);
    const r = w.settle(TRUST);
    const now = w.green();
    const usable = tested.filter((c) => c !== from && w.contains(from, c) && w.contains(c, tip));
    if (usable.length === 0) {
      assert.equal(now, from, r.out);
      stayed += 1;
    } else {
      assert.ok(usable.includes(now), `round ${round}: ${now} is not one of the usable commits\n${r.out}`);
      assert.ok(!usable.some((c) => c !== now && w.contains(now, c)), `round ${round}: a newer usable commit contains it`);
      assert.equal(r.code, 0);
      moved += 1;
    }
  }
  assert.ok(moved >= 5 && stayed >= 5, `both cases seen: moved ${moved}, stayed ${stayed}`);
});

test('develop-green absent: the newest commit with a receipt, and nothing for a commit off develop', (t) => {
  const w = world(t);
  const night = w.land('night');
  const tip = w.land('tip');
  const off = w.commit('off');
  w.receipt(off);
  assert.equal(w.settle(TRUST).code, 3);
  assert.equal(w.green(), '');
  w.receipt(night);
  assert.equal(w.settle(TRUST).code, 0);
  assert.equal(w.green(), night);
  assert.notEqual(tip, night);
});

// ---- which machine gates develop -------------------------------------------------------------------------------------

test('no receipt setting leaves develop without a full gate: the receipt counts here, or npm run gate starts here', (t) => {
  /** @type {Array<Record<string, string>>} */
  const settings = [{}];
  for (const [name, values] of /** @type {Array<[string, string[]]>} */ ([
    ['TILL_GATE_CLOUD_RECEIPT', ['accept', 'ignore', 'off', 'typo']],
    ['TILL_GATE_CLOUD_RECEIPT_BRANCH', ['accept', 'ignore', '0', 'typo']],
    ['TILL_GATE_CLOUD_RECEIPT_SIGNED', ['off', 'on', 'typo']],
    ['TILL_GATE_CLOUD_RECEIPT_PLATFORM', ['fill', 'any', 'same', 'typo']],
    ['TILL_GATE_CLOUD_RECEIPT_GREEN', ['fill', 'trust', 'typo']],
    ['TILL_GATE_CLOUD_RECEIPT_TIMEOUT_MS', ['typo']],
    ['TILL_GATE_CLOUD_RECEIPT_PROMOTION', ['accept', 'typo']],
    ['TILL_GATE_DEVELOP', ['before', 'typo']],
    ['TILL_GATE_DEVELOP_FULL', ['cloud', 'local', 'typo']],
  ])) for (const value of values) settings.push({ [name]: value });
  for (const env of settings) {
    const w = world(t);
    w.setGreen(w.land('base'));
    const night = w.land('night');
    // The night runs on this platform here, so that `same` can accept it.
    w.receipt(night, { host: { platform: process['platform'], cpus: 2 } });
    w.land('morning');
    const r = w.settle(env);
    const taken = w.green() === night;
    const gated = /^npm run gate$/m.test(r.calls);
    assert.ok(taken !== gated, `${JSON.stringify(env)}: taken ${taken}, gated here ${gated}\n${r.out}`);
  }
});

// ---- red verdicts ----------------------------------------------------------------------------------------------------

/** base (green), an older commit, and a newer one judged red on this machine. @param {ReturnType<typeof world>} w */
function redTip(w, /** @type {string | undefined} */ nightPath = undefined) {
  const base = w.land('base');
  w.setGreen(base);
  const night = w.land('night', nightPath);
  const bad = w.land('bad');
  w.settle({ TILL_GATE_DEVELOP_FULL: 'local' });
  assert.equal(w.state().state, 'red');
  return { base, night, bad };
}
const warnsRed = (/** @type {ReturnType<typeof world>} */ w, /** @type {string} */ from) => /RED/.test(w.hook(['--plan', '--from', from]).out);

test('a kept red goes away with the first green that contains it, not before, and with a develop that dropped it', (t) => {
  const w = world(t);
  const { night } = redTip(w);
  w.receipt(night);
  assert.equal(w.settle(TRUST).code, 0);
  assert.equal(w.settle(TRUST).code, 3, 'nothing new');
  assert.ok(warnsRed(w, night), 'still red after two runs');
  const fixed = w.land('fixed');
  w.receipt(fixed);
  w.settle(TRUST);
  assert.equal(w.green(), fixed);
  assert.ok(!warnsRed(w, night), 'the green that contains it clears it');

  const v = world(t);
  const red = redTip(v);
  v.git('checkout', '-q', '--detach', red.night);
  const fresh = v.land('fresh');
  v.receipt(fresh);
  v.settle(TRUST);
  assert.equal(v.green(), fresh);
  assert.ok(!warnsRed(v, red.night), 'develop no longer contains the red commit');
});

// N1. `inheritGreen` writes green without the check `markGreenByReceipt` got: when last night's commit differs from a
// tree that passed here in docs alone, the newer red vanishes.
test('the red of a newer commit also survives a night that is taken over as "docs only"', (t) => {
  const w = world(t);
  const { base, night } = redTip(w, 'docs/night.md');
  w.cache(base, 'gate', 'web');
  w.receipt(night);
  w.settle();
  assert.equal(w.green(), night);
  assert.ok(warnsRed(w, night));
});

// N2. The early return asks only where the ref stands. When this machine judged that very commit red afterwards
// (TILL_GATE_DEVELOP_FULL=local), settle says exit 0, "fit for an upgrade", above a status that reads RED.
test('gate:settle does not exit 0 on a tip whose last verdict is red', (t) => {
  const w = world(t);
  w.land('base');
  const tip = w.land('tip');
  w.receipt(tip);
  w.settle();
  assert.equal(w.green(), tip);
  assert.equal(w.settle({ TILL_GATE_DEVELOP_FULL: 'local', TILL_GATE_CLOUD_RECEIPT: 'ignore' }).code, 1);
  const r = w.settle();
  assert.match(r.out, /last background gate: RED/);
  assert.notEqual(r.code, 0);
});

// ---- the fast cache --------------------------------------------------------------------------------------------------

test('a fast pass is reused for the same change set, also after the D279 docs-only reuse, and for no other', (t) => {
  const w = world(t);
  const base = w.land('base');
  const engine = w.commit('engine');
  const docs = w.commit('docs', 'docs/probe.md');
  const run = (/** @type {string} */ from, /** @type {Record<string, string>} */ env = {}) => w.hook(['--plan', '--run', '--from', from, '--to', docs], env);
  assert.match(run(engine).calls, /^suites /m);
  assert.match(run(engine).out, /already passed this lane/);
  assert.match(run(base).calls, /^suites /m, 'another change set runs');
  assert.match(run(base).out, /already passed this lane/);

  // D279: `before`, and the engine commit passed the full gate here: the lane is the docs paths alone, under their own key.
  const v = world(t);
  const vb = v.land('base');
  v.cache(v.commit('engine'), 'gate', 'web');
  const vd = v.commit('docs', 'docs/probe.md');
  const again = () => v.hook(['--plan', '--run', '--from', vb, '--to', vd], { TILL_GATE_DEVELOP: 'before' });
  assert.match(again().out, /only in 1 docs file/);
  assert.match(again().out, /already passed this lane/);
  assert.match(v.hook(['--plan', '--run', '--from', vb, '--to', vd]).calls, /^suites /m, 'the engine change set is not covered by it');
  assert.match(v.hook([], {}, line(vd, 'main', vb)).calls, /^npm run gate$/m, 'main is full');
});

// ---- a new staging or main -------------------------------------------------------------------------------------------

test('a new staging or main is full, alone and beside develop, with a fast line and a receipt branch present', (t) => {
  const w = world(t);
  const base = w.land('base');
  const tip = w.land('work');
  w.receipt(tip);
  assert.equal(w.hook(['--plan', '--run', '--from', base]).code, 0);
  for (const ref of ['staging', 'main']) {
    for (const lines of [line(tip, ref, ZERO), line(tip, 'develop', base) + line(tip, ref, ZERO), line(tip, ref, ZERO) + line(tip, 'develop', base)]) {
      for (const env of [{}, { TILL_GATE_CLOUD_RECEIPT_BRANCH: 'accept' }, { TILL_GATE_CLOUD_RECEIPT_PROMOTION: 'accept' }]) {
        const r = w.hook([], env, lines);
        assert.match(r.calls, /^npm run gate$/m, r.out);
        assert.equal(r.code, 1);
      }
    }
  }
});

// ---- the exit codes of gate:settle -----------------------------------------------------------------------------------

test('gate:settle: 0 moved and 0 on the tip, 1 red, 2 not tested, 3 no new receipt, 4 origin not reached', (t) => {
  const w = world(t);
  w.setGreen(w.land('base'));
  const night = w.land('night');
  assert.equal(w.settle().code, 3);
  w.receipt(night);
  assert.equal(w.settle({ TILL_GATE_MIN_FREE_GB: '9999999' }).code, 2);
  w.flag('suites-red');
  assert.equal(w.settle().code, 1);
  rmSync(join(w.dir, 'suites-red'));
  assert.equal(w.settle().code, 0);
  assert.equal(w.settle().code, 0);
  w.git('remote', 'set-url', 'origin', join(w.dir, 'gone.git'));
  assert.equal(w.settle().code, 4);
});

// N3. `tryGit(['update-ref', ...])` drops a failure: the status and exit 0 say develop-green moved, the ref did not.
test('gate:settle does not exit 0 when develop-green could not be written', (t) => {
  const w = world(t);
  const base = w.land('base');
  w.setGreen(base);
  w.receipt(w.land('night'));
  writeFileSync(join(w.at, '.git', 'refs', 'till', 'develop-green.lock'), '');
  const r = w.settle();
  assert.equal(w.green(), base);
  assert.notEqual(r.code, 0, r.out);
});

// N4. A crash (the checkout cannot be made) ends in Node's exit 1, which reads "red": nothing was tested.
test('gate:settle exits 2, not 1, when its checkout cannot be made', (t) => {
  const w = world(t);
  w.setGreen(w.land('base'));
  w.receipt(w.land('night'));
  writeFileSync(join(w.at, '.git', 'worktrees'), 'in the way\n');
  const r = w.settle();
  assert.doesNotMatch(r.out, /last background gate: RED/);
  assert.equal(r.code, 2, r.out);
});
