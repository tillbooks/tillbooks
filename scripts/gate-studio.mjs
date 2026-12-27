#!/usr/bin/env node
/**
 * The Studio test stage of the full gate (`npm run gate:studio`, run from `app/` after the Studio build), with the
 * load retry (owner decision, 21.12.2026).
 *
 * It runs the whole vitest suite as before (`vitest run --maxWorkers=${TILL_STUDIO_WORKERS:-4}`), with vitest's JSON
 * report written next to the normal output. When the run fails, ONLY the failed test files run once more, alone
 * (`--maxWorkers=1`). Each that passes prints `[gate-studio] LOAD RETRY passed: <file>`; the stage is green when all
 * of them pass, and red when any fails again. The first run's failure output stays in the log above the retry.
 *
 * Settings: TILL_STUDIO_WORKERS (default 4), TILL_TEST_LOAD_RETRY (default 1 = on, 0 = off, shared with the node
 * runner), TILL_STUDIO_RETRY_MAX (default 10: more failed files than that is a real break and is not retried).
 * The decision rules are `scripts/lib/studio-retry.mjs`, unit-tested in `test/scripts/studio-retry.test.mjs`.
 *
 * TILL_STUDIO_RESULT_FILE (unset = off): where it writes `{ complete, failed: [test files] }`, for the second run after
 * a red cloud gate (D322, scripts/lib/red-run.mjs); `complete` is false when a run was red without naming a file, or
 * had an unhandled error (no file name stands for it).
 *
 * Usage (from app/): node ../scripts/gate-studio.mjs [vitest file filters...] [--related <source files...>]
 *   no filter = the whole suite; `--related` adds a second run, `vitest related` to those files
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decideAfterFullRun, failedFiles, retryOutcome } from './lib/studio-retry.mjs';

const APP = process.cwd();
const UNHANDLED = fileURLToPath(new URL('./lib/vitest-unhandled-reporter.mjs', import.meta.url));
/** @param {string} line */
const say = (line) => console.log(`[gate-studio] ${line}`);

const scratch = mkdtempSync(join(tmpdir(), 'till-studio-'));
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));

/**
 * One vitest run with the default reporter on screen and the JSON report in a file.
 * @param {string} name @param {string[]} extra @param {string[]} [mode] `['run']`, or `['related', '--run']`
 */
function vitest(name, extra, mode = ['run']) {
  const out = join(scratch, `${name}.json`);
  const errors = join(scratch, `${name}.errors`);
  const result = spawnSync('npx', ['vitest', ...mode, '--reporter=default', '--reporter=json', `--outputFile.json=${out}`, `--reporter=${UNHANDLED}`, ...extra], {
    cwd: APP,
    stdio: 'inherit',
    env: { ...process.env, TILL_STUDIO_ERRORS_FILE: errors },
  });
  let report = null;
  /** @type {number | null} null: the run did not get as far as saying */
  let unhandled = null;
  try {
    report = JSON.parse(readFileSync(out, 'utf8'));
  } catch {
    /* no report: the decision treats it as unknown */
  }
  try {
    unhandled = Number(readFileSync(errors, 'utf8'));
  } catch {
    /* killed, or it never started */
  }
  return { exitCode: result.status, report, unhandled, appDir: APP };
}

const workers = `--maxWorkers=${process.env.TILL_STUDIO_WORKERS ?? '4'}`;
const args = process.argv.slice(2);
const at = args.indexOf('--related');
const filters = at < 0 ? args : args.slice(0, at);
const related = at < 0 ? [] : args.slice(at + 1);

/** What TILL_STUDIO_RESULT_FILE gets: the files that stayed red, and whether every red run named its files. */
const result = { complete: true, failed: /** @type {string[]} */ ([]) };

/**
 * One run and its load retry; what stays red goes into `result`.
 * @param {string} name @param {string[]} extra @param {string[]} [mode]
 * @returns {number} the exit code
 */
function stage(name, extra, mode) {
  const full = vitest(name, [workers, ...extra], mode);
  const decision = decideAfterFullRun({ ...full, env: process.env });
  if (decision.action === 'green') return 0;
  if (decision.action === 'red') {
    say(`red: ${decision.reason}`);
    const failed = failedFiles(full.report, APP) ?? [];
    if (failed.length === 0 || full.unhandled !== 0) result.complete = false;
    result.failed.push(...failed);
    return full.exitCode || 1;
  }
  say(`LOAD RETRY: ${decision.files.length} failed test file(s) run once more, alone (--maxWorkers=1):`);
  for (const f of decision.files) say(`  ${f}`);
  const retry = vitest('retry', ['--maxWorkers=1', ...decision.files]);
  const outcome = retryOutcome(decision.files, retry);
  for (const f of outcome.recovered) say(`LOAD RETRY passed: ${f}`);
  for (const f of outcome.stillFailing) say(`LOAD RETRY failed again: ${f}`);
  say(`LOAD RETRY: ${outcome.recovered.length} of ${decision.files.length} file(s) passed alone, ${outcome.stillFailing.length} still failing.`);
  result.failed.push(...outcome.stillFailing);
  return outcome.stillFailing.length === 0 ? 0 : 1;
}

let code = stage('full', filters);
if (related.length > 0) code = stage('related', ['--passWithNoTests', ...related], ['related', '--run']) || code;
if (process.env.TILL_STUDIO_RESULT_FILE) writeFileSync(process.env.TILL_STUDIO_RESULT_FILE, JSON.stringify(result));
process.exit(code);
