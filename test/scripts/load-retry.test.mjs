// The load retry of the node test runner (scripts/lib/load-retry.mjs, scripts/run-node-tests.mjs; owner decision,
// 21.12.2026): a file that timed out, was cancelled or hung runs once more, alone; a real failure never does.
// The runner runs on tiny fixture files in a temp folder, never on the suite. All fixtures are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyPass, loadRetryEnabled, outcomeOf, retryTimeoutMs, retryVerdict } from '../../scripts/lib/load-retry.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const RUNNER = join(ROOT, 'scripts', 'run-node-tests.mjs');

test('outcomeOf: a pass, a timeout, a cancel, a real failure, and a real failure beside a timeout', () => {
  assert.deepEqual(outcomeOf({ file: 'a', passed: true, types: [], ms: 5 }), { kind: 'pass' });
  assert.deepEqual(outcomeOf({ file: 'a', passed: false, types: ['testTimeoutFailure'], ms: 600_400 }), { kind: 'load', reason: 'timed out after 600s' });
  assert.deepEqual(outcomeOf({ file: 'a', passed: false, types: ['cancelledByParent', 'subtestsFailed'], ms: 9 }), { kind: 'load', reason: 'cancelled' });
  assert.equal(outcomeOf({ file: 'a', passed: false, types: ['testCodeFailure'], ms: 9 }).kind, 'real');
  assert.equal(outcomeOf({ file: 'a', passed: false, types: ['testTimeoutFailure', 'testCodeFailure'], ms: 9 }).kind, 'real', 'an assertion failure is never retried, even in a file that also timed out');
  assert.equal(outcomeOf({ file: 'a', passed: false, types: ['hookFailure'], ms: 9 }).kind, 'real');
  assert.equal(outcomeOf({ file: 'a', passed: false, types: ['uncaughtException', 'cancelledByParent'], ms: 9 }).kind, 'real');
  assert.equal(outcomeOf({ file: 'a', passed: false, types: ['subtestsFailed'], ms: 9 }).kind, 'real', 'a failure we cannot name is not called load');
  assert.equal(outcomeOf({ file: 'a', passed: false, types: [], ms: 9 }).kind, 'real');
  assert.equal(outcomeOf({ file: 'a', passed: true, types: ['testCodeFailure'], ms: 9 }).kind, 'real', 'a failure type wins over a passed flag');
});

test('classifyPass: a hung run retries what was in flight and re-runs what it never reached; a capped run retries nothing', () => {
  const records = new Map([
    ['ok', { file: 'ok', passed: true, types: [], ms: 1 }],
    ['slow', { file: 'slow', passed: false, types: ['testTimeoutFailure'], ms: 600_000 }],
    ['bad', { file: 'bad', passed: false, types: ['testCodeFailure'], ms: 1 }],
  ]);
  const files = ['ok', 'slow', 'bad', 'inflight', 'never'];
  const hung = classifyPass(files, { records, seen: new Set(['ok', 'slow', 'bad', 'inflight']), killed: 'hung' });
  assert.deepEqual(hung.passed, ['ok']);
  assert.deepEqual(hung.real.map((r) => r.file), ['bad']);
  assert.deepEqual(hung.load.map((r) => r.file), ['slow', 'inflight']);
  assert.deepEqual(hung.notStarted, ['never']);
  const capped = classifyPass(files, { records, seen: new Set(['inflight']), killed: 'cap' });
  assert.deepEqual(capped.real.map((r) => r.file), ['bad', 'inflight', 'never']);
  assert.deepEqual(capped.notStarted, []);
  const ended = classifyPass(files, { records, seen: new Set(), killed: null });
  assert.deepEqual(ended.real.map((r) => r.file), ['bad', 'inflight', 'never'], 'a file without a result after a normal end is red');
});

test('retryVerdict: only a file that passed alone recovers', () => {
  const load = [{ file: 'a', reason: 'timed out after 600s' }, { file: 'b', reason: 'cancelled' }, { file: 'c', reason: 'cancelled' }];
  const retry = classifyPass(['a', 'b', 'c'], {
    records: new Map([
      ['a', { file: 'a', passed: true, types: [], ms: 1 }],
      ['b', { file: 'b', passed: false, types: ['testCodeFailure'], ms: 1 }],
    ]),
    seen: new Set(['a', 'b']),
    killed: null,
  });
  const verdict = retryVerdict(load, retry);
  assert.deepEqual(verdict.recovered, [{ file: 'a', reason: 'timed out after 600s' }]);
  assert.deepEqual(verdict.stillFailing.map((s) => s.file), ['b', 'c']);
  assert.match(verdict.stillFailing[0].reason, /^cancelled; alone: testCodeFailure$/);
});

test('the settings: on by default, 0 turns the retry off; the retry budget defaults to twice the per-file one', () => {
  assert.equal(loadRetryEnabled({}), true);
  assert.equal(loadRetryEnabled({ TILL_TEST_LOAD_RETRY: '1' }), true);
  assert.equal(loadRetryEnabled({ TILL_TEST_LOAD_RETRY: '0' }), false);
  assert.equal(retryTimeoutMs({}, 600_000), 1_200_000);
  assert.equal(retryTimeoutMs({ TILL_TEST_RETRY_TIMEOUT_MS: '5000' }, 600_000), 5000);
  assert.equal(retryTimeoutMs({ TILL_TEST_RETRY_TIMEOUT_MS: 'x' }, 600_000), 1_200_000);
});

// ---- The runner, end to end, on fixture files. ------------------------------------------------------------------

function cleanEnv(extra) {
  const env = { ...process.env, TILL_TEST_RESUME: '0', ...extra };
  delete env.NODE_TEST_CONTEXT;
  for (const key of ['TILL_TEST_LOAD_RETRY', 'TILL_TEST_RETRY_TIMEOUT_MS', 'TILL_TEST_IDLE_MS']) if (!(key in extra)) delete env[key];
  return env;
}

/** A sandbox with fixture files; `slowOnce` sleeps past the budget the first time only (it leaves a marker). */
function withFixtures(body) {
  const dir = mkdtempSync(join(tmpdir(), 'till-retry-'));
  const marker = join(dir, 'marker');
  const runs = join(dir, 'runs');
  const write = (name, source) => {
    const f = join(dir, name);
    writeFileSync(f, source);
    return f;
  };
  const fixtures = {
    pass: write('pass.test.mjs', `import test from 'node:test';\ntest('fine', () => {});\n`),
    slowOnce: write(
      'slow-once.test.mjs',
      `import test from 'node:test';\nimport { appendFileSync, existsSync, writeFileSync } from 'node:fs';\n` +
        `test('slow the first time', async () => {\n  appendFileSync(${JSON.stringify(runs)}, 's');\n` +
        `  if (!existsSync(${JSON.stringify(marker)})) { writeFileSync(${JSON.stringify(marker)}, '1'); await new Promise((r) => setTimeout(r, 6000)); }\n});\n`,
    ),
    real: write(
      'real.test.mjs',
      `import test from 'node:test';\nimport { appendFileSync } from 'node:fs';\ntest('wrong', () => { appendFileSync(${JSON.stringify(runs)}, 'r'); throw new Error('a real failure'); });\n`,
    ),
  };
  try {
    return body({ fixtures, runCount: (c) => (existsSync(runs) ? readFileSync(runs, 'utf8').split('').filter((x) => x === c).length : 0) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runRunner(files, extra = {}) {
  return spawnSync(process.execPath, [RUNNER, ...files], {
    cwd: ROOT,
    encoding: 'utf8',
    env: cleanEnv({ TILL_TEST_TIMEOUT_MS: '2000', TILL_TEST_CONCURRENCY: '2', TILL_TEST_RETRY_TIMEOUT_MS: '20000', ...extra }),
    timeout: 120_000,
  });
}

test('a file that timed out passes alone: the run is green, says so, and still shows the first failure', () => {
  withFixtures(({ fixtures, runCount }) => {
    const run = runRunner([fixtures.pass, fixtures.slowOnce]);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /failureType: 'testTimeoutFailure'/, 'the first failure stays in the output');
    assert.ok(run.stderr.includes(`[run-node-tests] LOAD RETRY passed: ${fixtures.slowOnce} (first run: timed out after 2s)`), run.stderr);
    assert.match(run.stderr, /LOAD RETRY: 1 of 1 file\(s\) passed alone, 0 still failing\./);
    assert.equal(runCount('s'), 2);
  });
});

test('a real failure is never retried and keeps the run red; nor are the timeouts beside it', () => {
  withFixtures(({ fixtures, runCount }) => {
    const run = runRunner([fixtures.real, fixtures.slowOnce]);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.equal(runCount('r'), 1, 'the real failure ran once');
    assert.equal(runCount('s'), 1, 'red either way, so nothing is retried');
    assert.ok(run.stderr.includes(`FAILED: ${fixtures.real} (testCodeFailure)`), run.stderr);
    assert.doesNotMatch(run.stderr, /LOAD RETRY passed/);
  });
});

test('TILL_TEST_LOAD_RETRY=0: a timeout is red, as before', () => {
  withFixtures(({ fixtures, runCount }) => {
    const run = runRunner([fixtures.slowOnce], { TILL_TEST_LOAD_RETRY: '0' });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.equal(runCount('s'), 1);
  });
});
