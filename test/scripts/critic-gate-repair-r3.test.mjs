// Critic r3 of the second run after a red cloud gate (D322 point 7): the fixes to r2. Non-author, 22.12.2026.
// Findings: docs/planning/critics/gate-repair-critic-r3.md; an open one is `todo` with its id. The world is that of r1 and
// r2: the real gate:cloud in throwaway repositories with a stand-in npm. Offline, all data invented.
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
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-repair3-'));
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
  const gate = (/** @type {string[]} */ args = [], /** @type {Record<string, string>} */ env = {}, cwd = at) => {
    writeFileSync(join(dir, 'calls.log'), '');
    const r = spawnSync(process.execPath, ['--import', preload, script('gate-cloud.mjs'), ...args], { cwd, encoding: 'utf8', env: cleanGitEnv({ ...base, TILL_GATE_CLOUD_DIR: join(dir, 'runs'), ...env }), timeout: 120_000 });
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

// U1. A red branch whose tree reached develop under another commit (a squash onto an unmoved develop): its tested commit is in
// no later history, so no later red run ever contains it. Every second run is a full one until the result is pruned.
test('a red branch that was squashed stops blocking once a later red run on develop covers it', { todo: 'U1' }, (t) => {
  const w = world(t);
  w.must('checkout', '-q', '-b', 'claude/squash-probe');
  redAt(w, w.land({ 'docs/part.md': 'x\n' }), [M]);
  w.must('checkout', '-q', 'develop');
  w.must('merge', '-q', '--squash', 'claude/squash-probe');
  w.must('commit', '-q', '-m', 'squashed');
  w.push();
  redAt(w, w.land({ 'docs/night.md': 'x\n' }), [T]);
  w.land({ 'docs/fix.md': 'x\n' });
  assert.match(w.gate(['--check', '--after']).out, /--after: the red run of/);
});

// U2. One result that cannot be read blocks every second run until it is pruned, also after a later full night.
test('an unreadable old result stops blocking once a later red run contains its commit', { todo: 'U2' }, (t) => {
  const w = world(t);
  const old = w.land({ 'docs/old.md': 'x\n' });
  const sha = w.git(['commit-tree', old.tree, '-p', old.commit, '-m', 'till gate red v9'], {}).stdout.trim();
  w.must('push', '-q', 'origin', `${sha}:refs/heads/claude/gate-night/${old.tree}`);
  redAt(w, w.land({ 'docs/night.md': 'x\n' }), [T]);
  w.land({ 'docs/fix.md': 'x\n' });
  assert.match(w.gate(['--check', '--after']).out, /--after: the red run of/);
});

// U3. In a shallow checkout gate:status says the next run is a full gate. It is not: gate:cloud fetches the history first.
test('gate:status in a shallow checkout does not announce a full gate that will not run', (t) => {
  const w = world(t);
  redAt(w, w.land({ 'docs/night.md': 'x\n' }), [T]);
  for (const i of [1, 2, 3]) w.land({ [`docs/more${i}.md`]: 'x\n' });
  const shallow = join(w.dir, 'shallow');
  w.must('clone', '-q', '--depth', '2', '--branch', 'develop', `file://${join(w.dir, 'origin.git')}`, shallow);
  const r = spawnSync(process.execPath, [script('pre-push-gate.mjs'), '--status'], { cwd: shallow, encoding: 'utf8', env: cleanGitEnv({ ...TEMP_REPO_GIT }) });
  assert.match(r.stdout, /red cloud run:/);
  assert.doesNotMatch(r.stdout, /The next one is a full gate/);
});

test('an unshallow that fails ends in the full gate, and leaves the checkout as it was', (t) => {
  const w = world(t);
  const night = w.land({ 'docs/night.md': 'x\n' });
  redAt(w, night, [T]);
  for (const i of [1, 2, 3]) w.land({ [`docs/more${i}.md`]: 'x\n' });
  const shallow = join(w.dir, 'shallow');
  w.must('clone', '-q', '--depth', '2', '--branch', 'develop', `file://${join(w.dir, 'origin.git')}`, shallow);
  // A `git` in front of the real one that refuses only the unshallow.
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', env: cleanGitEnv() }).stdout.trim();
  writeFileSync(join(w.dir, 'bin', 'git'), `#!/bin/sh\ncase " $* " in *" --unshallow "*) exit 128;; esac\nexec "${real}" "$@"\n`);
  chmodSync(join(w.dir, 'bin', 'git'), 0o755);
  const r = w.gate(['--check', '--after'], {}, shallow);
  assert.match(r.out, /the full gate runs, this checkout is shallow/);
  rmSync(join(w.dir, 'bin', 'git'));
  assert.equal(w.must('-C', shallow, 'rev-parse', '--is-shallow-repository'), 'true');
  // The real run: the history comes, the second run runs, HEAD and the files stay.
  const head = w.must('-C', shallow, 'rev-parse', 'HEAD');
  w.broken(T);
  const real2 = w.gate(['--after'], {}, shallow);
  assert.ok(nodeCall(real2.calls).startsWith('test -- ') && nodeCall(real2.calls).includes(T), real2.out);
  assert.equal(real2.code, 1);
  assert.deepEqual([w.must('-C', shallow, 'rev-parse', 'HEAD'), w.must('-C', shallow, 'status', '--porcelain')], [head, '']);
});
