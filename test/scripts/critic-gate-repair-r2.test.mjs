// Critic r2 of the second run after a red cloud gate (D322 point 7): the fixes to r1. Non-author, 22.12.2026.
// Findings: docs/planning/critics/gate-repair-critic-r2.md; an open one is `todo` with its id. The world is that of r1: the
// real gate:cloud in throwaway repositories with a stand-in npm that fails exactly when a broken file is run. Offline,
// all data invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEMP_REPO_GIT, cleanGitEnv } from '../lib/git-env.mjs';
import { provenance } from '../../scripts/lib/cloud-receipt.mjs';
import { redMessage } from '../../scripts/lib/red-run.mjs';
import { fetchReceiptFrom, fetchRed, publishRed, redBasis } from '../../scripts/lib/receipt-git.mjs';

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
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-repair2-'));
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

/** A red result for `at`, pushed as gate:cloud pushes it. @param {any} w @param {{ commit: string, tree: string }} at @param {string[]} node */
const redAt = (w, at, node) => assert.ok(publishRed(w.git, /** @type {any} */ ({
  version: 1, ...at, startedAt: '2026-12-22T00:00:00.000Z', finishedAt: '2026-12-22T01:00:00.000Z', durationSec: 60,
  stages: { typecheck: 'ok', style: 'ok', node: 'failed', studio: 'ok', web: 'ok' }, node, studio: [],
  chain: { fullTree: at.tree, fullCommit: at.commit, fullAt: new Date().toISOString(), steps: 0 },
})).pushed);

// ---- Open findings ---------------------------------------------------------------------------------------------------

// S1. `redBasis` dropped the cap of 2000 commits. `spawnSync` keeps 1 MiB of output unless told otherwise, a line is 82
// bytes, so from 12'788 commits on the log is cut, reads as failed, and there is never a basis. develop has 14'994.
test('a history of 13000 commits, like develop in a full clone, still gets a second run', (t) => {
  const w = world(t);
  const from = w.must('rev-parse', 'HEAD');
  const tree = w.must('rev-parse', 'HEAD^{tree}');
  let text = '';
  for (let i = 0; i < 13_000; i += 1) text += `commit refs/heads/develop\ncommitter p <p@x.invalid> ${1_800_000_000 + i} +0000\ndata 1\nc\n${i === 0 ? `from ${from}\n` : ''}\n`;
  assert.equal(w.git(['fast-import', '--quiet', '--force'], { input: text }).status, 0);
  assert.equal(w.must('rev-parse', 'HEAD^{tree}'), tree);
  const night = w.land({ 'docs/night.md': 'x\n' });
  redAt(w, night, [T]);
  w.land({ 'docs/fix.md': 'x\n' });
  assert.match(w.gate(['--check', '--after']).out, /--after: the red run of/);
});

// S2. A commit that only SHARES the red tree counts as the red run's commit. Second run A (red) never ran T, the next full
// night B saw T fail, B is reverted: the tip has A's tree and contains B, so A is the basis and T is dropped.
test('a red run whose tree comes back by a revert does not hide a newer full red run', (t) => {
  const w = world(t);
  w.land({ 'docs/night.md': 'x\n' });
  w.broken(M);
  w.gate();
  w.land({ 'src/core/bank/lines.ts': 'export const a = 2;\n' });
  w.broken(M, T);
  assert.equal(nodeCall(w.gate(['--after']).calls).includes(T), false, 'the accepted price: T is not selected');
  const night = w.land({ 'docs/more.md': 'x\n' });
  w.gate();
  assert.deepEqual(fetchRed(w.git, night.tree, 20_000)?.node, [M, T], 'the next night sees it');
  w.must('revert', '--no-edit', 'HEAD');
  w.push();
  w.broken(T);
  const tip = w.land({ 'docs/fix.md': 'x\n' });
  const r = w.gate(['--after']);
  assert.equal(w.receipt(tip.tree), null, `a receipt while T is broken: ${nodeCall(r.calls)}`);
});

// S3. A shallow checkout hides a red run behind its boundary, and `redBasis` does not know it.
test('a shallow checkout that cannot see every red run of its history does not get a second run', (t) => {
  const w = world(t);
  w.must('checkout', '-q', '-b', 'claude/train-probe');
  redAt(w, w.land({ 'docs/train.md': 'x\n' }), [T]);
  for (let i = 0; i < 5; i += 1) w.land({ [`docs/t${i}.md`]: 'x\n' });
  w.must('checkout', '-q', 'develop');
  redAt(w, w.land({ 'docs/night.md': 'x\n' }), [M]);
  w.must('merge', '-q', '--no-ff', '--no-edit', 'claude/train-probe');
  const tip = w.push();
  assert.match(String(redBasis(w.git, tip.commit, 20_000).reason), /two red runs/, 'the full clone sees both');
  const shallow = join(w.dir, 'shallow');
  w.must('clone', '-q', '--depth', '4', '--branch', 'develop', `file://${join(w.dir, 'origin.git')}`, shallow);
  assert.equal(redBasis((args, opts) => w.git(['-C', shallow, ...args], opts), tip.commit, 20_000).tree, null);
});

// ---- What held -------------------------------------------------------------------------------------------------------

test('60 random histories with merges, octopus merges and trees that come back: the basis contains every other red run', (t) => {
  const w = world(t);
  let seed = 11;
  const rnd = (/** @type {number} */ n) => ((seed = (seed * 1103515245 + 12345) % 2147483648) >> 8) % n;
  const trees = Array.from({ length: 7 }, (_, i) => {
    const blob = w.git(['hash-object', '-w', '--stdin'], { input: `${i}\n` }).stdout.trim();
    return w.git(['mktree'], { input: `100644 blob ${blob}\tf\n` }).stdout.trim();
  });
  let short = 0;
  for (let round = 0; round < 60; round += 1) {
    /** @type {{ sha: string, tree: string, past: Set<string> }[]} */
    const made = [];
    for (let i = 0; i < 9; i += 1) {
      const parents = [...new Set(i === 0 ? [] : Array.from({ length: 1 + rnd(3) }, () => made[Math.max(0, i - 1 - rnd(3))]))];
      const tree = trees[rnd(trees.length)];
      const sha = w.must('commit-tree', tree, ...parents.flatMap((p) => ['-p', p.sha]), '-m', `${round}.${i}`);
      made.push({ sha, tree, past: new Set([sha, ...parents.flatMap((p) => [...p.past])]) });
    }
    // Real results (the author's change after S2: the TESTED commit decides, so a listing alone no longer does).
    const reds = new Map([made[rnd(9)], made[rnd(9)]].map((c) => [c.tree, c]));
    const listing = [...reds.values()].map((c) => {
      const at = '2026-12-22T00:00:00.000Z';
      const text = redMessage({ version: 1, tree: c.tree, commit: c.sha, startedAt: at, finishedAt: at, durationSec: 1, stages: { typecheck: 'failed', style: 'ok', node: 'ok', studio: 'ok', web: 'ok' }, node: [], studio: [], chain: { fullTree: c.tree, fullCommit: c.sha, fullAt: at, steps: 0 } });
      const result = w.git(['commit-tree', c.tree, '-p', c.sha, '-F', '-'], { input: text }).stdout.trim();
      w.must('update-ref', `refs/till/gate-night/${c.tree}`, result);
      return `${result}\trefs/heads/claude/gate-night/${c.tree}`;
    }).join('\n');
    const tip = made[8];
    const got = redBasis((args, opts) => (args[0] === 'ls-remote' ? { status: 0, stdout: listing, stderr: '' } : args[0] === 'fetch' ? { status: 0, stdout: '', stderr: '' } : w.git(args, opts)), tip.sha, 1000).tree;
    const past = new Set(made.filter((c) => tip.past.has(c.sha)).map((c) => c.tree));
    const mine = [...reds.values()].filter((c) => past.has(c.tree));
    const holds = (/** @type {string} */ tree) => mine.some((c) => c.tree === tree && mine.every((o) => c.past.has(o.sha)));
    if (got === null) assert.ok(!mine.some((c) => holds(c.tree)), 'a basis was there');
    else assert.ok(holds(got));
    if (got !== null) short += 1;
  }
  assert.ok(short > 20, `${short} short runs`);
});

test('a second run is the basis of the next one, and a red run off this history does not count', (t) => {
  const w = world(t);
  w.land({ 'docs/night.md': 'x\n' });
  w.broken(T);
  w.gate();
  const again = w.land({ 'docs/fix0.md': 'x\n' });
  w.gate(['--after']);
  w.must('checkout', '-q', '-b', 'claude/other-probe');
  redAt(w, w.land({ 'docs/other.md': 'x\n' }), [M]);
  w.must('checkout', '-q', 'develop');
  w.must('merge', '-q', '--no-ff', '--no-edit', again.commit);
  const tip = w.land({ 'docs/fix1.md': 'x\n' });
  const { tree, reason } = redBasis(w.git, tip.commit, 20_000);
  assert.deepEqual({ tree, reason }, { tree: again.tree, reason: null });
});

test('the text of gate:status and the hook names a second run, and a full receipt reads as before', () => {
  const r = /** @type {any} */ ({ host: { platform: 'probeos' }, startedAt: '2026-12-22T00:00:00Z', finishedAt: '2026-12-22T01:00:00Z' });
  assert.equal(provenance(r, 'probe'), 'tagged by probe, ran on probeos, 2026-12-22 00:00 to 2026-12-22 01:00 UTC');
  assert.match(provenance({ ...r, after: { tree: 'c'.repeat(40), fullTree: 'd'.repeat(40) } }, 'probe'), /SECOND RUN after the red tree cccccccccc.*dddddddddd: not for staging or main/);
});

const MODULES = fileURLToPath(new URL('../../app/node_modules', import.meta.url));
test('the real gate-studio: green stays green, the load retry works, and an unhandled error is seen in run and related', { skip: existsSync(join(MODULES, 'vitest')) ? false : 'app/node_modules is not installed' }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-studio2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'src'));
  symlinkSync(MODULES, join(dir, 'node_modules'));
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(dir, 'vitest.config.ts'), "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['src/**/*.test.ts'] } });\n");
  writeFileSync(join(dir, 'src', 's.ts'), 'export const s = 1;\n');
  writeFileSync(join(dir, 'src', 'alone.ts'), 'export const a = 1;\n');
  const put = (/** @type {string} */ name, /** @type {string} */ body) => writeFileSync(join(dir, 'src', `${name}.test.ts`), `import { existsSync, writeFileSync } from 'node:fs';\nimport { test, expect } from 'vitest';\nimport { s } from './s';\ntest('${name}', () => { expect(s).toBe(1); ${body} });\n`);
  const once = `if (!existsSync('${dir}/once')) { writeFileSync('${dir}/once', ''); throw new Error('load'); }`;
  const leak = "setTimeout(() => { Promise.reject(new Error('late')); }, 0); return new Promise((r) => setTimeout(r, 80));";
  const run = (/** @type {string[]} */ ...args) => {
    const env = cleanGitEnv({ TILL_STUDIO_RESULT_FILE: join(dir, 'result.json'), TILL_TEST_LOAD_RETRY: '1' });
    delete env.NODE_TEST_CONTEXT;
    rmSync(join(dir, 'once'), { force: true });
    const r = spawnSync(process.execPath, [script('gate-studio.mjs'), ...args], { cwd: dir, encoding: 'utf8', env, timeout: 120_000 });
    return [r.status, JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8'))];
  };
  const green = [0, { complete: true, failed: [] }];
  put('ok', '');
  assert.deepEqual(run(), green);
  assert.deepEqual(run('src/ok.test.ts', '--related', 'src/alone.ts'), green, 'nothing related');
  put('flaky', once);
  assert.deepEqual(run(), green, 'the load retry');
  put('flaky', `${once} ${leak}`);
  assert.deepEqual(run(), [1, { complete: true, failed: ['src/flaky.test.ts'] }], 'an error only in the retry keeps the named file red');
  put('flaky', once);
  put('leak', leak);
  assert.deepEqual(run('src/ok.test.ts', '--related', 'src/s.ts'), [1, { complete: false, failed: ['src/flaky.test.ts'] }]);
  rmSync(join(dir, 'src', 'leak.test.ts'));
  put('crash', "process.kill(process.pid, 'SIGKILL'); return new Promise(() => {});");
  assert.deepEqual(run('src/crash.test.ts'), [1, { complete: false, failed: ['src/crash.test.ts'] }], 'a killed worker');
});
