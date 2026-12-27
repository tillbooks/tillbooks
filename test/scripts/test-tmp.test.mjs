// The temp folders of a node test run (scripts/run-node-tests.mjs, scripts/lib/test-tmp.mjs) and the
// free-space refusal of the gate (scripts/pre-push-gate.mjs --with-lock).
//
// The runner is started on ONE tiny fixture file, never on the suite, with TMPDIR pointed at a sandbox
// folder this test owns, so it counts what the run leaves behind without touching the real temp folder.
// The fixture leaks a `mkdtemp` folder on purpose: that is exactly the debris the root exists to remove.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MIN_FREE_GB_DEFAULT,
  checkFreeSpace,
  createRunTmpRoot,
  finishRunTmpRoot,
  keepTmp,
  minFreeGb,
  tmpEnv,
} from '../../scripts/lib/test-tmp.mjs';

// A test process carries NODE_TEST_CONTEXT, which would make a nested `node --test` report in the runner's
// machine format instead of TAP: the spawned runner gets the environment without it.
function cleanEnv(extra) {
  const env = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const RUNNER = join(ROOT, 'scripts', 'run-node-tests.mjs');
const GATE = join(ROOT, 'scripts', 'pre-push-gate.mjs');

/** A sandbox folder (the runner's TMPDIR) plus a fixture test file, removed after `body`. */
async function withSandbox(fixtureSource, body) {
  const sandbox = mkdtempSync(join(tmpdir(), 'till-tmpcheck-'));
  const base = join(sandbox, 'tmp');
  mkdirSync(base);
  const fixture = join(sandbox, 'fixture.test.mjs');
  writeFileSync(fixture, fixtureSource);
  try {
    return await body({ base, fixture });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

const LEAKS = (outcome) => `
import test from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
test('leaks one folder on purpose', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-leaked-'));
  writeFileSync(join(dir, 'ledger.db'), 'x'.repeat(1000));
  console.log('FIXTURE_TMPDIR=' + tmpdir());
  ${outcome}
});
`;

function runRunner(fixture, base, extraEnv = {}) {
  return spawnSync(process.execPath, [RUNNER, fixture], {
    cwd: ROOT,
    encoding: 'utf8',
    env: cleanEnv({ TMPDIR: base, TMP: base, TEMP: base, TILL_TEST_KEEP_TMP: '', ...extraEnv }),
    timeout: 120000,
  });
}

test('after a passing run the private temp root, and the folder a test leaked in it, are gone', async () => {
  await withSandbox(LEAKS(''), ({ base, fixture }) => {
    const run = runRunner(fixture, base);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const seen = /FIXTURE_TMPDIR=(.+)/.exec(run.stdout)?.[1] ?? '';
    assert.ok(seen.startsWith(join(base, 'till-run-')), `the child saw the private root as its temp folder: ${seen}`);
    assert.deepEqual(readdirSync(base), [], 'nothing is left in the temp folder');
  });
});

test('after a failing run the private temp root is gone too, and the exit code still fails', async () => {
  await withSandbox(LEAKS("throw new Error('fails on purpose');"), ({ base, fixture }) => {
    const run = runRunner(fixture, base);
    assert.notEqual(run.status, 0, 'the failing test fails the run');
    assert.deepEqual(readdirSync(base), [], 'nothing is left in the temp folder');
  });
});

test('TILL_TEST_KEEP_TMP=1 keeps the root, prints its path, and keeps what the test leaked in it', async () => {
  await withSandbox(LEAKS(''), ({ base, fixture }) => {
    const run = runRunner(fixture, base, { TILL_TEST_KEEP_TMP: '1' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const kept = readdirSync(base);
    assert.equal(kept.length, 1, `exactly one folder is kept: ${kept.join(', ')}`);
    assert.match(kept[0], /^till-run-/);
    const printed = /kept at (\S+)/.exec(run.stderr)?.[1] ?? '';
    assert.ok(printed.endsWith(kept[0]), `the printed path names the kept folder: ${printed}`);
    assert.ok(readdirSync(join(base, kept[0])).some((name) => name.startsWith('till-leaked-')), 'the leaked folder is inside it');
  });
});

test('SIGTERM to the runner stops the run and removes the temp root', async () => {
  const hang = `
import test from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
test('waits for a signal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-leaked-'));
  writeFileSync(join(dir, 'ready'), '1');
  console.log('READY');
  await new Promise((resolve) => setTimeout(resolve, 60000));
});
`;
  await withSandbox(hang, async ({ base, fixture }) => {
    const child = spawn(process.execPath, [RUNNER, fixture], {
      cwd: ROOT,
      env: cleanEnv({ TMPDIR: base, TMP: base, TEMP: base, TILL_TEST_KEEP_TMP: '' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    const exited = new Promise((done) => child.on('exit', (code, signal) => done({ code, signal })));
    const deadline = Date.now() + 60000;
    while (!out.includes('READY') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    assert.ok(out.includes('READY'), `the fixture started: ${out}`);
    child.kill('SIGTERM');
    const { code } = await exited;
    assert.equal(code, 143, 'the runner exits with 128 + SIGTERM');
    assert.deepEqual(readdirSync(base), [], 'and nothing is left in the temp folder');
  });
});

// D279: the runner stops a run for SILENCE, not for taking long. These three pin the difference.
const HANGS = `
import test from 'node:test';
test('never finishes', async () => { await new Promise((resolve) => setTimeout(resolve, 60000)); });
`;
const SLOW_BUT_WORKING = `
import test from 'node:test';
for (let i = 0; i < 12; i += 1) {
  test('step ' + i, async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
}
`;

test('a run that goes silent is stopped as HUNG, fails, and still removes the temp root', async () => {
  await withSandbox(HANGS, ({ base, fixture }) => {
    const run = runRunner(fixture, base, { TILL_TEST_IDLE_MS: '2500' });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stderr, /HUNG: no output for \d+s/);
    assert.deepEqual(readdirSync(base), [], 'nothing is left in the temp folder');
  });
});

test('a run that is slow but keeps reporting is NOT stopped, though it lasts far past the idle limit', async () => {
  await withSandbox(SLOW_BUT_WORKING, ({ base, fixture }) => {
    const started = Date.now();
    const run = runRunner(fixture, base, { TILL_TEST_IDLE_MS: '1500' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.ok(Date.now() - started > 3000, 'the run took longer than twice the idle limit');
    assert.doesNotMatch(run.stderr, /HUNG|CAP:/);
  });
});

test('the last-resort cap (TILL_TEST_WALL_MS) still ends a run that keeps reporting', async () => {
  await withSandbox(SLOW_BUT_WORKING, ({ base, fixture }) => {
    const run = runRunner(fixture, base, { TILL_TEST_IDLE_MS: '60000', TILL_TEST_WALL_MS: '2000' });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stderr, /CAP: the run passed its last-resort limit/);
    assert.deepEqual(readdirSync(base), [], 'nothing is left in the temp folder');
  });
});

test('the runner env helpers: a root below the given base, TMPDIR/TMP/TEMP, keep only for "1"', () => {
  const base = mkdtempSync(join(tmpdir(), 'till-tmpcheck-'));
  try {
    const root = createRunTmpRoot(base);
    assert.ok(root.startsWith(join(base, 'till-run-')));
    assert.deepEqual(tmpEnv(root), { TMPDIR: root, TMP: root, TEMP: root });
    assert.equal(keepTmp({ TILL_TEST_KEEP_TMP: '1' }), true);
    assert.equal(keepTmp({ TILL_TEST_KEEP_TMP: '0' }), false);
    assert.equal(keepTmp({}), false);
    assert.deepEqual(finishRunTmpRoot(root, { TILL_TEST_KEEP_TMP: '1' }), { kept: true });
    assert.ok(existsSync(root), 'kept');
    assert.deepEqual(finishRunTmpRoot(root, {}), { kept: false });
    assert.ok(!existsSync(root), 'removed');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

const GB = 1024 ** 3;
const statfsOf = (freeGb) => () => ({ bavail: Math.round(freeGb * GB) / 4096, bsize: 4096 });

test('checkFreeSpace refuses below the threshold with one sentence naming the free space and the folder', () => {
  const result = checkFreeSpace({ dir: '/some/tmp', env: {}, statfs: statfsOf(3.2) });
  assert.equal(result.ok, false);
  assert.equal(result.minGb, MIN_FREE_GB_DEFAULT);
  assert.match(result.message, /only 3\.2 GB free/);
  assert.match(result.message, /5 GB/);
  assert.match(result.message, /\/some\/tmp/);
  assert.match(result.message, /till-\*/);
  assert.ok(!result.message.includes('\n') && result.message.split('. ').length === 1, 'one sentence');
});

test('checkFreeSpace passes at or above the threshold, honours TILL_GATE_MIN_FREE_GB, 0 switches it off', () => {
  assert.equal(checkFreeSpace({ dir: '/t', env: {}, statfs: statfsOf(5) }).ok, true, 'exactly the default is enough');
  assert.equal(checkFreeSpace({ dir: '/t', env: {}, statfs: statfsOf(50) }).ok, true);
  assert.equal(checkFreeSpace({ dir: '/t', env: { TILL_GATE_MIN_FREE_GB: '20' }, statfs: statfsOf(12) }).ok, false);
  assert.equal(checkFreeSpace({ dir: '/t', env: { TILL_GATE_MIN_FREE_GB: '10' }, statfs: statfsOf(12) }).ok, true);
  assert.equal(checkFreeSpace({ dir: '/t', env: { TILL_GATE_MIN_FREE_GB: '0' }, statfs: statfsOf(0.1) }).ok, true);
  assert.equal(minFreeGb({ TILL_GATE_MIN_FREE_GB: 'banana' }), MIN_FREE_GB_DEFAULT, 'an unreadable value falls back');
  assert.equal(minFreeGb({ TILL_GATE_MIN_FREE_GB: '-3' }), MIN_FREE_GB_DEFAULT);
  assert.equal(minFreeGb({ TILL_GATE_MIN_FREE_GB: '' }), MIN_FREE_GB_DEFAULT);
});

test('checkFreeSpace does not block a gate when the volume cannot be read', () => {
  const result = checkFreeSpace({
    dir: '/t',
    env: {},
    statfs: () => {
      throw new Error('ENOENT');
    },
  });
  assert.equal(result.ok, true);
});

test('the real temp volume is readable here, so the default check runs against real numbers', () => {
  const result = checkFreeSpace({ env: { TILL_GATE_MIN_FREE_GB: '0' } });
  assert.equal(result.ok, true);
  assert.ok(Number.isFinite(result.freeGb) && result.freeGb > 0, `free space read: ${result.freeGb}`);
});

test('`pre-push-gate --with-lock` refuses below the threshold, before it takes the lock or runs the command', () => {
  const run = spawnSync(process.execPath, [GATE, '--with-lock', process.execPath, '-e', "console.log('COMMAND_RAN')"], {
    cwd: ROOT,
    encoding: 'utf8',
    env: cleanEnv({ TILL_GATE_MIN_FREE_GB: '999999999', TILL_GATE_LOCK_HELD: '' }),
    timeout: 60000,
  });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.ok(!run.stdout.includes('COMMAND_RAN'), 'the command did not run');
  assert.match(run.stderr, /only .* GB free, less than the 999999999 GB a full gate needs/);
  assert.match(run.stderr, /till-\*/);
  assert.ok(run.stderr.includes(tmpdir()), 'it names the folder to clean');
});

test('ratchet: every full-gate entry checks the free space first, and the background gate reports untested, not red', () => {
  const cli = readFileSync(new URL('../../scripts/pre-push-gate.mjs', import.meta.url), 'utf8');
  const entry = cli.slice(cli.indexOf("argv[0] === '--with-lock'"));
  assert.ok(entry.indexOf('checkFreeSpace()') >= 0 && entry.indexOf('checkFreeSpace()') < entry.indexOf('return withLock('), '--with-lock checks before the lock');
  const full = cli.slice(cli.indexOf('function runFull'));
  assert.ok(full.indexOf('checkFreeSpace()') >= 0 && full.indexOf('checkFreeSpace()') < full.indexOf('withLock('), 'the blocking push gate checks before the lock');
  assert.match(cli, /markUntested\(target, space\.message\);\n\s+return 2;/, 'the background gate reports untested');
  assert.match(cli, /options\.env = \{ \.\.\.options\.env, TILL_GATE_MIN_FREE_GB: '0' \};/, 'and its nested gate does not refuse a second time (that would be RED)');
});

// D279 (17.12.2026): the run goes through node's run() API (scripts/lib/run-files.mjs) so the given file order holds;
// these pin that it still behaves as `node --test` did: the order, a failure, a failing TODO.
test('the runner starts the files in the order it is given (node --test would sort them)', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'till-order-'));
  try {
    const log = join(sandbox, 'log');
    const files = ['z', 'a', 'm'].map((n) => {
      const f = join(sandbox, `${n}.test.mjs`);
      writeFileSync(f, `import test from 'node:test';\nimport { appendFileSync } from 'node:fs';\ntest('${n}', () => { appendFileSync(${JSON.stringify(log)}, '${n}'); });\n`);
      return f;
    });
    const run = spawnSync(process.execPath, [RUNNER, ...files], { cwd: ROOT, encoding: 'utf8', env: cleanEnv({ TILL_TEST_CONCURRENCY: '1' }), timeout: 120000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(readFileSync(log, 'utf8'), 'zam');
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('a failing test fails the run; a failing TODO test does not', async () => {
  await withSandbox(`import test from 'node:test';\ntest('fails', () => { throw new Error('boom'); });\n`, ({ base, fixture }) => {
    const run = runRunner(fixture, base);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /not ok 1 - fails/);
  });
  await withSandbox(`import test from 'node:test';\ntest('known gap', { todo: 'later' }, () => { throw new Error('boom'); });\n`, ({ base, fixture }) => {
    const run = runRunner(fixture, base);
    assert.equal(run.status, 0, run.stdout + run.stderr);
  });
});
