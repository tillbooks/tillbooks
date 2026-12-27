// Critic r1 of the second run after a red cloud gate (D322 point 7, `gate:cloud -- --after`), non-author, 22.12.2026.
// Findings: docs/planning/critics/gate-repair-critic-r1.md; an open one is `todo` with its id. The real gate:cloud in
// throwaway repositories with a stand-in npm that fails exactly when a broken file is run. Offline, all data invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEMP_REPO_GIT, cleanGitEnv } from '../lib/git-env.mjs';
import { fetchReceiptFrom, fetchRed, newestRedTree } from '../../scripts/lib/receipt-git.mjs';
import { STAGES, planRepair, repairLimits } from '../../scripts/lib/red-run.mjs';

const script = (/** @type {string} */ name) => fileURLToPath(new URL(`../../scripts/${name}`, import.meta.url));

/** The stand-in npm: `test` and `gate:studio` fail when a file listed in `<dir>/broken` is among what they run. */
const NPM = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const dir = process.env.PROBE_DIR;
const args = process.argv.slice(2);
appendFileSync(dir + '/calls.log', args.join(' ') + '\\n');
if (args[0] === 'ci') process.exit(existsSync(dir + '/no-ci') ? 1 : 0);
const broken = existsSync(dir + '/broken') ? readFileSync(dir + '/broken', 'utf8').split('\\n').filter(Boolean) : [];
const at = args.indexOf('--');
const named = at < 0 ? [] : args.slice(at + 1);
const stage = (kind, file, total) => {
  if (existsSync(dir + '/crash-' + kind)) process.exit(1);
  const whole = named.length === 0 || named[0] === '--related';
  const failed = broken.filter((f) => (kind === 'node' ? f.startsWith('test/') : f.startsWith('src/')) && (whole || named.includes(f)));
  console.log(total);
  writeFileSync(file, JSON.stringify({ complete: true, failed }));
  process.exit(failed.length > 0 ? 1 : 0);
};
if (args[0] === 'test') stage('node', process.env.TILL_TEST_RESULT_FILE, '# tests 1\\n# pass 1\\n# fail 0');
if (args[1] === 'gate:studio') stage('studio', process.env.TILL_STUDIO_RESULT_FILE, '      Tests  1 passed (1)');
`;

/** @param {import('node:test').TestContext} t */
function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-repair-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(dir, 'npm.mjs'), NPM);
  for (const [name, body] of [['npm', `exec "${process.execPath}" "${dir}/npm.mjs" "$@"`], ['gitleaks', 'echo 8'], ['osascript', 'exit 0']]) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const preload = join(dir, 'preload.mjs');
  writeFileSync(preload, `process.getuid = () => 1000;\nObject.defineProperty(process, 'platform', { value: ${JSON.stringify(['lin', 'ux'].join(''))} });\n`);
  /** @type {Record<string, string>} */
  const cleared = {};
  for (const key of Object.keys(process.env)) if (key.startsWith('TILL_')) cleared[key] = '';
  for (const key of ['TILL_GATE_CLOUD_WEB', 'TILL_GATE_CLOUD_PUSH', 'TILL_GATE_CLOUD_BACKSTOP', 'TILL_GATE_PREFLIGHT']) delete cleared[key];
  const base = { ...TEMP_REPO_GIT, ...cleared, PROBE_DIR: dir, TZ: 'Europe/Zurich', PATH: `${bin}:${process.env.PATH ?? ''}` };
  const at = join(dir, 'session');
  /** @type {import('../../scripts/lib/receipt-git.mjs').GitRun} */
  const git = (args, opts = {}) => {
    const r = spawnSync('git', args, { cwd: existsSync(at) ? at : dir, input: opts.input, encoding: 'utf8', env: cleanGitEnv({ ...base, ...(opts.env ?? {}) }) });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const must = (/** @type {string[]} */ ...args) => {
    const r = git(args);
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  must('init', '-q', '--bare', join(dir, 'origin.git'));
  must('clone', '-q', join(dir, 'origin.git'), at);
  must('checkout', '-q', '-b', 'develop');
  const here = () => ({ commit: must('rev-parse', 'HEAD'), tree: must('rev-parse', 'HEAD^{tree}') });
  const push = () => {
    must('push', '-q', 'origin', 'HEAD');
    must('fetch', '-q', 'origin');
    return here();
  };
  const land = (/** @type {Record<string, string | null>} */ files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(at, path)), { recursive: true });
      if (text === null) rmSync(join(at, path));
      else writeFileSync(join(at, path), text);
    }
    must('add', '-A');
    must('commit', '-q', '-m', 'probe');
    return push();
  };
  const gate = (/** @type {string[]} */ args = [], /** @type {Record<string, string>} */ env = {}) => {
    writeFileSync(join(dir, 'calls.log'), '');
    const r = spawnSync(process.execPath, ['--import', preload, script('gate-cloud.mjs'), ...args], { cwd: at, encoding: 'utf8', env: cleanGitEnv({ ...base, TILL_GATE_CLOUD_DIR: join(dir, 'runs'), ...env }), timeout: 120_000 });
    return { code: r.status, out: `${r.stdout}${r.stderr}`, calls: readFileSync(join(dir, 'calls.log'), 'utf8').split('\n').filter((l) => l && !l.startsWith('ci ')) };
  };
  const broken = (/** @type {string[]} */ ...files) => writeFileSync(join(dir, 'broken'), files.join('\n'));
  const flag = (/** @type {string} */ name, /** @type {boolean} */ on) => (on ? writeFileSync(join(dir, name), '') : rmSync(join(dir, name), { force: true }));
  const receipt = (/** @type {string} */ tree) => /** @type {any} */ (fetchReceiptFrom(git, tree, { timeoutMs: 20_000, branches: true }).receipt);
  land({
    'src/core/bank/lines.ts': 'export const a = 1;\n', 'src/core/tax/rates.ts': 'export const r = 1;\n', 'test/style/s.test.mjs': '// convention\n',
    'test/bank/b.test.mjs': '// bank\n', 'test/trip/t.test.mjs': '// trip\n', 'test/misc/m.test.mjs': '// misc\n',
    'app/src/audit.test.tsx': '// studio\n', 'app/src/x.test.tsx': '// studio\n', 'app/package.json': '{}\n', 'web/package.json': '{}\n',
  });
  return { dir, git, must, land, push, gate, broken, flag, receipt };
}
const T = 'test/trip/t.test.mjs';
const M = 'test/misc/m.test.mjs';
const nodeCall = (/** @type {string[]} */ calls) => calls.find((c) => c === 'test' || c.startsWith('test ')) ?? '';

// ---- Open findings ---------------------------------------------------------------------------------------------------

// R1. `newestRedTree` takes the first tree with a result in --topo-order, and after a merge that is the merged branch's
// line: a red train result, days or hours older, is preferred to last night's red of develop, whose failures are lost.
test('the red run a second run rests on is the newest one, also when a branch with an older red result was merged', (t) => {
  const w = world(t);
  w.must('checkout', '-q', '-b', 'claude/train-probe');
  w.land({ 'docs/train.md': 'x\n' });
  w.broken(M);
  assert.equal(w.gate().code, 1, 'the train, gated red');
  w.must('checkout', '-q', 'develop');
  const night = w.land({ 'src/core/bank/lines.ts': 'export const a = 2;\n' });
  w.broken(T);
  assert.equal(w.gate().code, 1, 'the night on develop, red later');
  assert.deepEqual(fetchRed(w.git, night.tree, 20_000)?.node, [T]);
  w.must('merge', '-q', '--no-ff', '--no-edit', 'claude/train-probe');
  const tip = w.push();
  // T is still broken. The second run must run it, so it must be red.
  const r = w.gate(['--after']);
  assert.ok(nodeCall(r.calls) === 'test' || nodeCall(r.calls).includes(T), `T was never run: ${nodeCall(r.calls)}`);
  assert.equal(r.code, 1);
  assert.equal(w.receipt(tip.tree), null, 'no receipt while the test that failed last night still fails');
});

// R2. vitest's JSON report does not carry unhandled errors, so a red run with one failed file AND an unhandled error in
// another file is written as complete. The second run never runs that other file. Real vitest, needs app/node_modules.
const MODULES = fileURLToPath(new URL('../../app/node_modules', import.meta.url));
test('a red Studio run with an unhandled error beside a failed file is not a complete result', { skip: existsSync(join(MODULES, 'vitest')) ? false : 'app/node_modules is not installed' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-studio-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'src'));
  symlinkSync(MODULES, join(dir, 'node_modules'));
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(dir, 'vitest.config.ts'), "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['src/**/*.test.ts'] } });\n");
  writeFileSync(join(dir, 'src', 'leak.test.ts'), "import { test } from 'vitest';\ntest('leaks', () => { setTimeout(() => { Promise.reject(new Error('late')); }, 0); return new Promise((r) => setTimeout(r, 80)); });\n");
  const file = join(dir, 'result.json');
  const run = (/** @type {boolean} */ bad) => {
    writeFileSync(join(dir, 'src', 'bad.test.ts'), `import { test, expect } from 'vitest';\ntest('one', () => { expect(${bad ? 1 : 2}).toBe(2); });\n`);
    const env = cleanGitEnv({ TILL_STUDIO_RESULT_FILE: file, TILL_TEST_LOAD_RETRY: '1' });
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, [script('gate-studio.mjs')], { cwd: dir, encoding: 'utf8', env, timeout: 120_000 });
    return { code: r.status, result: JSON.parse(readFileSync(file, 'utf8')) };
  };
  assert.deepEqual(run(false), { code: 1, result: { complete: false, failed: [] } }, 'alone, the unhandled error keeps the whole suite red');
  const both = run(true);
  assert.equal(both.code, 1);
  assert.equal(both.result.complete, false, 'the leak is a failure no file name stands for');
});

// R3. `--after` falls back to an older red result when the newest red run left none, so the gate must say to run without it
// (it used to say "the next run is a full one"). Fixed as the report proposes; this probe follows the printed line.
test('when the result of a red run could not be pushed, the gate says to go on without --after, and that run is full', (t) => {
  const w = world(t);
  w.land({ 'docs/a.md': 'x\n' });
  w.broken(M);
  w.gate();
  w.land({ 'src/core/bank/lines.ts': 'export const a = 2;\n' });
  w.broken(T);
  const hook = join(w.dir, 'origin.git', 'hooks', 'pre-receive');
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, '#!/bin/sh\nexit 1\n');
  chmodSync(hook, 0o755);
  const second = w.gate();
  assert.match(second.out, /could not be pushed[^]*this red run left no result: after the fix, run npm run gate:cloud WITHOUT --after/);
  rmSync(hook);
  const tip = w.land({ 'docs/b.md': 'x\n' });
  const r = w.gate();
  assert.equal(nodeCall(r.calls), 'test', 'every suite');
  assert.equal(w.receipt(tip.tree), null, 'T is still broken');
});

// R4. `--after <commit>` takes the named run without looking for a newer one: a stale line from an old log is enough.
test('--after <an older red run> does not drop what a newer red run saw fail', (t) => {
  const w = world(t);
  const old = w.land({ 'docs/a.md': 'x\n' });
  w.broken(M);
  w.gate();
  w.land({ 'src/core/bank/lines.ts': 'export const a = 2;\n' });
  w.broken(T);
  w.gate();
  const tip = w.land({ 'docs/b.md': 'x\n' });
  const r = w.gate(['--after', old.commit]);
  assert.ok(nodeCall(r.calls) === 'test' || nodeCall(r.calls).includes(T), `T was never run: ${nodeCall(r.calls)}`);
  assert.equal(w.receipt(tip.tree), null);
});

// ---- What held -------------------------------------------------------------------------------------------------------

test('linear history: a failure is carried until it passes, whatever the chain, and the diff starts at the newest red tree', (t) => {
  const w = world(t);
  const night = w.land({ 'docs/night.md': 'x\n' });
  w.broken(T, 'src/x.test.tsx');
  w.gate();
  const one = w.land({ 'src/core/tax/rates.ts': 'export const r = 2;\n' });
  const a = w.gate(['--after']);
  assert.equal(a.code, 1);
  assert.ok(nodeCall(a.calls).includes(T));
  assert.ok(a.calls.some((c) => c.startsWith('run gate:studio -- ') && c.includes('src/x.test.tsx') && c.endsWith('--related ../src/core/tax/rates.ts')), a.calls.join('\n'));
  assert.deepEqual([fetchRed(w.git, one.tree, 20_000)?.node, fetchRed(w.git, one.tree, 20_000)?.studio], [[T], ['src/x.test.tsx']]);
  w.broken(T);
  const two = w.land({ 'src/core/bank/lines.ts': 'export const a = 2;\n' });
  assert.equal(newestRedTree(w.git, two.commit, 20_000), one.tree);
  const b = w.gate(['--after']);
  assert.equal(b.code, 1);
  assert.ok(nodeCall(b.calls).includes(T) && nodeCall(b.calls).includes('test/bank/b.test.mjs'));
  assert.equal(w.receipt(two.tree), null);
  assert.deepEqual([fetchRed(w.git, two.tree, 20_000)?.chain.fullTree, fetchRed(w.git, two.tree, 20_000)?.chain.steps], [night.tree, 2]);
});

test('a stage that crashed, a runner without a result and a renamed failing test all run again', (t) => {
  const w = world(t);
  w.land({ 'docs/night.md': 'x\n' });
  w.broken(T);
  w.flag('crash-studio', true);
  w.gate();
  w.flag('crash-studio', false);
  w.broken('test/trip/renamed.test.mjs');
  const tip = w.land({ [T]: null, 'test/trip/renamed.test.mjs': '// trip\n' });
  const r = w.gate(['--after']);
  assert.ok(nodeCall(r.calls).includes('test/trip/renamed.test.mjs'), nodeCall(r.calls));
  assert.ok(r.calls.includes('run gate:studio'), 'all of Studio');
  assert.equal(r.code, 1);
  assert.equal(w.receipt(tip.tree), null);
});

test('npm ci failing in a second run leaves neither a receipt nor a new result', (t) => {
  const w = world(t);
  w.land({ 'docs/night.md': 'x\n' });
  w.broken(T);
  w.gate();
  w.broken();
  const tip = w.land({ 'docs/fix.md': 'x\n' });
  w.flag('no-ci', true);
  const r = w.gate(['--after']);
  assert.deepEqual([r.code, r.calls], [1, []]);
  assert.deepEqual([w.receipt(tip.tree), fetchRed(w.git, tip.tree, 20_000)], [null, null]);
});

test('the caller cannot point the result files elsewhere, and a second run without the website says so in its receipt', (t) => {
  const w = world(t);
  w.land({ 'docs/night.md': 'x\n' });
  w.broken(T);
  const stray = join(w.dir, 'stray.json');
  w.gate([], { TILL_TEST_RESULT_FILE: stray, TILL_STUDIO_RESULT_FILE: stray });
  assert.equal(existsSync(stray), false);
  w.broken();
  const tip = w.land({ 'docs/fix.md': 'x\n' });
  assert.equal(w.gate(['--after'], { TILL_GATE_CLOUD_WEB: '0' }).code, 0);
  assert.deepEqual([w.receipt(tip.tree).kinds, w.receipt(tip.tree).after.steps], [['gate'], 1]);
});

test('no spelling of a limit widens it: 40 odd values all read as 0', () => {
  const odd = ['-1', '+3', '1e9', '0x99', '2.5', '1_000', '1 000', 'Infinity', 'NaN', 'two', '3h', '٣', '４８', '48;', '"48"', 'null', 'true', '--', '1,5', '99 # x'];
  for (const [name, key] of /** @type {const} */ ([['TILL_GATE_REPAIR_MAX_HOURS', 'hours'], ['TILL_GATE_REPAIR_MAX_STEPS', 'steps']])) {
    for (const value of odd) assert.equal(repairLimits({ [name]: value })[key], 0, `${name}=${value}`);
  }
  assert.deepEqual(repairLimits({ TILL_GATE_REPAIR_MAX_STEPS: ' 7 ', TILL_GATE_REPAIR_MAX_HOURS: ' ' }), { hours: 48, steps: 7, engineFiles: 25, warnings: [] });
});

test('300 random red results and changes: every failed file that still exists runs, and an unfinished stage runs whole', () => {
  let seed = 7;
  const rnd = (/** @type {number} */ n) => ((seed = (seed * 1103515245 + 12345) % 2147483648) >> 8) % n;
  const all = Array.from({ length: 12 }, (_, i) => `test/d${i % 4}/s${i}.test.mjs`);
  const studioAll = Array.from({ length: 8 }, (_, i) => `src/c${i % 3}/v${i}.test.tsx`);
  const pool = [...all, ...studioAll.map((f) => `app/${f}`), 'src/core/a/m.ts', 'docs/x.md', 'app/src/y.json', 'brand/tokens.css', 'bin/till.mjs'];
  const sha = 'a'.repeat(40);
  for (let i = 0; i < 300; i += 1) {
    const some = (/** @type {string[]} */ list) => list.filter(() => rnd(3) === 0);
    const node = some(all);
    const studio = some(studioAll);
    const deleted = new Set(some(pool).filter(() => rnd(4) === 0));
    const state = (/** @type {string[]} */ failed) => (rnd(4) === 0 ? 'unknown' : failed.length > 0 ? 'failed' : 'ok');
    /** @type {any} */
    const stages = { ...Object.fromEntries(STAGES.map((s) => [s.name, 'ok'])), node: state(node), studio: state(studio) };
    const p = planRepair({
      red: { version: 1, tree: sha, commit: sha, startedAt: '', finishedAt: '', durationSec: 1, stages, node, studio, chain: { fullTree: sha, fullCommit: sha, fullAt: '2026-12-22T00:00:00.000Z', steps: rnd(2) } },
      paths: [...new Set([...some(pool), ...deleted])], contained: true, nodeTests: all.filter((f) => !deleted.has(f)), testHelpers: [], readSource: () => '',
      studioAudit: [], exists: (f) => !deleted.has(f), nowMs: Date.parse('2026-12-22T08:00:00.000Z'), env: {},
    });
    assert.ok(p.ok);
    if (stages.node === 'unknown') assert.equal(p.node, 'all');
    if (stages.studio === 'unknown') assert.equal(p.studio, 'all');
    if (p.node !== 'all') for (const f of node) assert.ok(deleted.has(f) ? p.gone.includes(f) : p.node.includes(f), f);
    if (p.studio !== 'all') for (const f of studio) assert.ok(deleted.has(`app/${f}`) ? p.gone.includes(`app/${f}`) : p.studio.files.includes(f), f);
  }
});
