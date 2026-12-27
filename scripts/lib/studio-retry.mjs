// The Studio stage's load retry (owner decision, 21.12.2026), the pure part of `scripts/gate-studio.mjs`.
//
// WHY. On this 8-core 8 GB Mac a Studio test that waits for focus or a settled render can fail in the full vitest run
// under load and pass alone: `app/src/surfaces/Journal/Journal.test.tsx` (72/72 alone) and earlier
// `app/src/surfaces/Attention/d215-line.test.tsx` each turned a 60+ minute gate red. So when the full run fails, ONLY
// the failed test FILES run once more, alone (`--maxWorkers=1`); the stage is green when every one of them passes, and
// a file that fails again keeps it red.
//
// What is never retried: a run whose JSON report is missing or unreadable, a run that failed without naming a failed
// file (an unhandled error, a config error), and a run with more failed files than TILL_STUDIO_RETRY_MAX (default 10:
// that many is a real break, not load, and running them one by one would only cost time).
//
// Settings: TILL_TEST_LOAD_RETRY (shared with the node runner, default 1 = on, 0 = off), TILL_STUDIO_RETRY_MAX.
// Tested in `test/scripts/studio-retry.test.mjs` on synthetic reports.

import { isAbsolute, relative, sep } from 'node:path';

export const STUDIO_RETRY_MAX = 10;

/** @param {Record<string, string | undefined>} env */
export function studioRetryMax(env) {
  const value = env.TILL_STUDIO_RETRY_MAX?.trim();
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : STUDIO_RETRY_MAX;
}

/**
 * The test files a vitest JSON report (`--reporter=json`, Jest-compatible) marks failed, relative to `appDir`, sorted.
 * @param {any} report the parsed JSON
 * @param {string} appDir
 * @returns {string[] | null} null when the report has no readable `testResults`
 */
export function failedFiles(report, appDir) {
  if (!report || !Array.isArray(report.testResults)) return null;
  /** @type {Set<string>} */
  const out = new Set();
  for (const result of report.testResults) {
    if (typeof result?.name !== 'string') continue;
    const failedInside = Array.isArray(result.assertionResults) && result.assertionResults.some((a) => a?.status === 'failed');
    if (result.status !== 'failed' && !failedInside) continue;
    const rel = isAbsolute(result.name) ? relative(appDir, result.name) : result.name;
    out.add(rel.split(sep).join('/'));
  }
  return [...out].sort();
}

/**
 * What to do after the full Studio run. `unhandled`: its unhandled errors, null when the run did not say, left out by a
 * caller that does not count them. The failed files passing alone would hide such an error, so it is never retried.
 * @param {{ exitCode: number | null, report: any, unhandled?: number | null, appDir: string, env: Record<string, string | undefined> }} run
 * @returns {{ action: 'green' } | { action: 'red', reason: string } | { action: 'retry', files: string[] }}
 */
export function decideAfterFullRun({ exitCode, report, unhandled = 0, appDir, env }) {
  if (exitCode === 0) return { action: 'green' };
  if ((env.TILL_TEST_LOAD_RETRY ?? '1').trim() === '0') return { action: 'red', reason: 'TILL_TEST_LOAD_RETRY=0' };
  const files = failedFiles(report, appDir);
  if (files === null) return { action: 'red', reason: 'no readable vitest JSON report, so the failed files are unknown' };
  if (files.length === 0) return { action: 'red', reason: 'the run failed without a failed test file (an unhandled error or a config error), not retried' };
  if (unhandled !== 0) return { action: 'red', reason: `${unhandled ?? 'an unknown number of'} unhandled error(s) beside the failed file(s), not retried` };
  const max = studioRetryMax(env);
  if (files.length > max) return { action: 'red', reason: `${files.length} failed test files, more than TILL_STUDIO_RETRY_MAX=${max}: not load, not retried` };
  return { action: 'retry', files };
}

/**
 * The verdict of the retry: which files passed alone. A file the retry report does not list as passed counts as
 * failing again (it may not have run at all).
 * @param {string[]} files the retried files
 * @param {{ exitCode: number | null, report: any, appDir: string }} retry
 * @returns {{ recovered: string[], stillFailing: string[] }}
 */
export function retryOutcome(files, { exitCode, report, appDir }) {
  /** @type {Set<string>} */
  const passed = new Set();
  if (report && Array.isArray(report.testResults)) {
    for (const result of report.testResults) {
      if (typeof result?.name !== 'string' || result.status !== 'passed') continue;
      if (Array.isArray(result.assertionResults) && result.assertionResults.some((a) => a?.status === 'failed')) continue;
      const rel = isAbsolute(result.name) ? relative(appDir, result.name) : result.name;
      passed.add(rel.split(sep).join('/'));
    }
  }
  // An exit code other than 0 with every file "passed" means something outside the files failed: trust the exit code.
  const recovered = exitCode === 0 ? files.filter((f) => passed.has(f)) : [];
  return { recovered, stillFailing: files.filter((f) => !recovered.includes(f)) };
}
