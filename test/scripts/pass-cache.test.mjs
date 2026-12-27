// Resume instead of restart (scripts/lib/pass-cache.mjs, scripts/run-node-tests.mjs; owner decision, 21.12.2026): a
// node test file that passed on this exact clean tree is not run again on it. Never across trees, nothing on a dirty
// checkout. The end-to-end cases run the runner in a throwaway git repository with one synthetic test file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitEnv } from '../../scripts/lib/git-env.mjs';
import {
  PASS_CACHE_MAX_AGE_MS,
  currentKey,
  keyStillHolds,
  passCacheDir,
  prunePassCache,
  readPassed,
  recordPassed,
  repoName,
  resumeEnabled,
} from '../../scripts/lib/pass-cache.mjs';

const RUNNER = join(resolve(fileURLToPath(new URL('../..', import.meta.url))), 'scripts', 'run-node-tests.mjs');
const TREE = 'a'.repeat(40);

/** A fake git: answers by the first arguments. */
const fakeGit = (/** @type {Record<string, string | null>} */ answers) => (/** @type {string[]} */ args) => answers[args.join(' ')] ?? null;
const cleanRepo = {
  'rev-parse --show-toplevel': '/repo',
  'rev-parse --git-common-dir': '.git',
  'rev-parse HEAD^{tree}': TREE,
  'status --porcelain': '',
};

test('currentKey: a clean checkout has a key (tree, Node, shared dir); a dirty one or no repository has none', () => {
  const clean = currentKey(fakeGit(cleanRepo), 'v22.0.0');
  assert.deepEqual(clean.key, { tree: TREE, node: 'v22.0.0', root: '/repo', dir: passCacheDir('/repo/.git') });
  assert.equal(passCacheDir('/repo/.git'), join('/repo/.git', 'till-gate-runs', 'pass-cache'));
  const dirty = currentKey(fakeGit({ ...cleanRepo, 'status --porcelain': ' M src/a.ts' }), 'v22.0.0');
  assert.equal(dirty.key, null);
  assert.match(/** @type {any} */ (dirty).reason, /uncommitted or untracked/);
  assert.equal(currentKey(fakeGit({}), 'v22.0.0').key, null);
  assert.equal(currentKey(fakeGit({ ...cleanRepo, 'status --porcelain': null }), 'v22.0.0').key, null, 'a failed status is no key');
});

test('keyStillHolds: false once the tree moves or the checkout gets dirty', () => {
  const key = /** @type {any} */ (currentKey(fakeGit(cleanRepo), 'v22')).key;
  assert.equal(keyStillHolds(fakeGit(cleanRepo), key), true);
  assert.equal(keyStillHolds(fakeGit({ ...cleanRepo, 'rev-parse HEAD^{tree}': 'b'.repeat(40) }), key), false);
  assert.equal(keyStillHolds(fakeGit({ ...cleanRepo, 'status --porcelain': '?? x' }), key), false);
});

test('repoName: repository-relative with forward slashes; a file outside the checkout is never recorded', () => {
  assert.equal(repoName('/repo', '/repo/test/a/b.test.mjs'), 'test/a/b.test.mjs');
  assert.equal(repoName('/repo', '/tmp/x.test.mjs'), null);
  assert.equal(repoName('/repo', '/repo'), null);
});

test('record and read: per tree and per Node version; merged, never overwritten; pruned after 7 days', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-passcache-'));
  try {
    const key = { tree: TREE, node: 'v22', root: '/repo', dir: join(dir, 'pass-cache') };
    assert.equal(readPassed(key).size, 0);
    recordPassed(key, ['test/a.test.mjs']);
    recordPassed(key, ['test/b.test.mjs']);
    assert.deepEqual([...readPassed(key).keys()].sort(), ['test/a.test.mjs', 'test/b.test.mjs']);
    assert.equal(readPassed({ ...key, tree: 'b'.repeat(40) }).size, 0, 'another tree inherits nothing');
    assert.equal(readPassed({ ...key, node: 'v24' }).size, 0, 'another Node version inherits nothing');
    writeFileSync(join(key.dir, `${'c'.repeat(40)}.json`), 'not json');
    assert.equal(readPassed({ ...key, tree: 'c'.repeat(40) }).size, 0, 'a broken file reads as empty');
    const old = join(key.dir, `${'d'.repeat(40)}.json`);
    writeFileSync(old, '{}');
    const past = (Date.now() - PASS_CACHE_MAX_AGE_MS - 60_000) / 1000;
    utimesSync(old, past, past);
    assert.equal(prunePassCache(key.dir), 1);
    assert.ok(!existsSync(old));
    assert.ok(existsSync(join(key.dir, `${TREE}.json`)), 'a fresh file stays');
    assert.equal(prunePassCache(join(dir, 'missing')), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the setting: on by default, 0 turns it off', () => {
  assert.equal(resumeEnabled({}), true);
  assert.equal(resumeEnabled({ TILL_TEST_RESUME: '0' }), false);
});

// ---- End to end: the runner in a throwaway repository. ----------------------------------------------------------

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function runnerEnv(extra = {}) {
  const env = { ...gitEnv(), TILL_TEST_CONCURRENCY: '2', ...extra };
  delete env.NODE_TEST_CONTEXT;
  delete env.TILL_TEST_RESUME;
  return { ...env, ...extra };
}

test('end to end: a passed file is skipped on the same tree, runs again on a new tree, and a dirty checkout records nothing', () => {
  const repo = mkdtempSync(join(tmpdir(), 'till-resume-'));
  try {
    const runs = join(repo, '..', `${repo.split('/').pop()}-runs`);
    mkdirSync(join(repo, 'test'));
    writeFileSync(join(repo, '.gitignore'), '*-runs\n');
    writeFileSync(join(repo, 'test', 'a.test.mjs'), `import test from 'node:test';\nimport { appendFileSync } from 'node:fs';\ntest('a', () => { appendFileSync(${JSON.stringify(runs)}, 'a'); });\n`);
    git(repo, 'init', '-q');
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'one');
    const run = (extra) => spawnSync(process.execPath, [RUNNER, 'test/a.test.mjs'], { cwd: repo, encoding: 'utf8', env: runnerEnv(extra), timeout: 60_000 });
    const count = () => (existsSync(runs) ? readFileSync(runs, 'utf8').length : 0);

    let r = run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(count(), 1);
    const cache = passCacheDir(join(repo, '.git'));
    assert.deepEqual(readdirSync(cache), [`${git(repo, 'rev-parse', 'HEAD^{tree}')}.json`]);

    r = run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(count(), 1, 'the same tree: skipped');
    assert.match(r.stderr, /RESUME: 1 file\(s\) already passed on this tree \([0-9a-f]{10}\), skipped; 0 to run/);

    r = run({ TILL_TEST_RESUME: '0' });
    assert.equal(count(), 2, 'TILL_TEST_RESUME=0 runs it');

    writeFileSync(join(repo, 'note.txt'), 'dirty');
    r = run();
    assert.equal(count(), 3, 'a dirty checkout skips nothing');
    assert.match(r.stderr, /RESUME: off for this run \(the working tree has uncommitted or untracked changes\)/);

    git(repo, 'add', '-A');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'two');
    r = run();
    assert.equal(count(), 4, 'a new tree runs everything');
    assert.equal(readdirSync(cache).length, 2);
    rmSync(runs, { force: true });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
