// The Studio stage's load retry (scripts/gate-studio.mjs, scripts/lib/studio-retry.mjs; owner decision, 21.12.2026):
// when the full vitest run fails, only the failed test FILES run once more, alone. Synthetic vitest JSON reports only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STUDIO_RETRY_MAX, decideAfterFullRun, failedFiles, retryOutcome, studioRetryMax } from '../../scripts/lib/studio-retry.mjs';

const APP = '/repo/app';
/** A vitest JSON report (Jest-compatible shape) with one entry per file: [path, 'passed' | 'failed']. */
const report = (/** @type {[string, string][]} */ files) => ({
  numFailedTestSuites: files.filter(([, s]) => s === 'failed').length,
  success: files.every(([, s]) => s === 'passed'),
  testResults: files.map(([name, status]) => ({ name, status, assertionResults: [{ status }] })),
});

test('failedFiles: the failed files, relative to app/, sorted; null for a report without testResults', () => {
  const r = report([
    [`${APP}/src/surfaces/Journal/Journal.test.tsx`, 'failed'],
    [`${APP}/src/app/nav-icons-unique.test.ts`, 'passed'],
    [`${APP}/src/surfaces/Attention/d215-line.test.tsx`, 'failed'],
  ]);
  assert.deepEqual(failedFiles(r, APP), ['src/surfaces/Attention/d215-line.test.tsx', 'src/surfaces/Journal/Journal.test.tsx']);
  assert.equal(failedFiles(null, APP), null);
  assert.equal(failedFiles({}, APP), null);
  // A file whose own status says passed but holds a failed assertion still counts as failed.
  assert.deepEqual(failedFiles({ testResults: [{ name: `${APP}/src/a.test.ts`, status: 'passed', assertionResults: [{ status: 'failed' }] }] }, APP), ['src/a.test.ts']);
});

test('decideAfterFullRun: green on exit 0; retry the failed files; red when it cannot tell which, when off, or when too many failed', () => {
  const env = {};
  assert.deepEqual(decideAfterFullRun({ exitCode: 0, report: null, appDir: APP, env }), { action: 'green' });
  const one = report([[`${APP}/src/surfaces/Journal/Journal.test.tsx`, 'failed']]);
  assert.deepEqual(decideAfterFullRun({ exitCode: 1, report: one, appDir: APP, env }), { action: 'retry', files: ['src/surfaces/Journal/Journal.test.tsx'] });
  assert.equal(decideAfterFullRun({ exitCode: 1, report: one, appDir: APP, env: { TILL_TEST_LOAD_RETRY: '0' } }).action, 'red', 'the setting turns it off');
  assert.equal(decideAfterFullRun({ exitCode: 1, report: null, appDir: APP, env }).action, 'red', 'no report: unknown files, no retry');
  const noneFailed = report([[`${APP}/src/a.test.ts`, 'passed']]);
  assert.match(/** @type {any} */ (decideAfterFullRun({ exitCode: 1, report: noneFailed, appDir: APP, env })).reason, /unhandled error/, 'a failure outside any file is not load');
  for (const unhandled of [1, null]) assert.match(/** @type {any} */ (decideAfterFullRun({ exitCode: 1, report: one, unhandled, appDir: APP, env })).reason, /unhandled error/, 'one beside a failed file is not load either');
  const many = report(Array.from({ length: STUDIO_RETRY_MAX + 1 }, (_, i) => [`${APP}/src/f${i}.test.ts`, 'failed']));
  assert.equal(decideAfterFullRun({ exitCode: 1, report: many, appDir: APP, env }).action, 'red', 'more failed files than the limit is a real break');
  assert.equal(decideAfterFullRun({ exitCode: 1, report: many, appDir: APP, env: { TILL_STUDIO_RETRY_MAX: '50' } }).action, 'retry', 'the limit is a setting');
});

test('studioRetryMax: default 10, a whole number from the setting, anything else falls back', () => {
  assert.equal(studioRetryMax({}), 10);
  assert.equal(studioRetryMax({ TILL_STUDIO_RETRY_MAX: '3' }), 3);
  assert.equal(studioRetryMax({ TILL_STUDIO_RETRY_MAX: 'many' }), 10);
});

test('retryOutcome: only a file the retry reports passed, on exit 0, recovers; a file that failed again or never ran stays red', () => {
  const files = ['src/a.test.tsx', 'src/b.test.tsx'];
  const both = report([[`${APP}/src/a.test.tsx`, 'passed'], [`${APP}/src/b.test.tsx`, 'passed']]);
  assert.deepEqual(retryOutcome(files, { exitCode: 0, report: both, appDir: APP }), { recovered: files, stillFailing: [] });
  const oneAgain = report([[`${APP}/src/a.test.tsx`, 'passed'], [`${APP}/src/b.test.tsx`, 'failed']]);
  assert.deepEqual(retryOutcome(files, { exitCode: 1, report: oneAgain, appDir: APP }), { recovered: [], stillFailing: files }, 'a red retry run recovers nothing');
  const missing = report([[`${APP}/src/a.test.tsx`, 'passed']]);
  assert.deepEqual(retryOutcome(files, { exitCode: 0, report: missing, appDir: APP }), { recovered: ['src/a.test.tsx'], stillFailing: ['src/b.test.tsx'] });
  assert.deepEqual(retryOutcome(files, { exitCode: 0, report: null, appDir: APP }).recovered, []);
});

test('gate:studio runs the Studio build, then this script; the script writes the JSON report and retries with one worker', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts['gate:studio'], 'cd app && npm run build && node ../scripts/gate-studio.mjs');
  const script = readFileSync(new URL('../../scripts/gate-studio.mjs', import.meta.url), 'utf8');
  assert.match(script, /'--reporter=json', `--outputFile\.json=\$\{out\}`/);
  assert.match(script, /vitest\('retry', \['--maxWorkers=1', \.\.\.decision\.files\]\)/);
  assert.match(script, /say\(`LOAD RETRY passed: \$\{f\}`\)/);
  assert.match(script, /TILL_STUDIO_WORKERS \?\? '4'/, 'the full run keeps its worker setting');
});
