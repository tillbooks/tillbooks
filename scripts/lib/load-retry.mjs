// The outcome of each test FILE in a node test run, and the load retry (owner decision, 21.12.2026).
//
// WHY. In 24 hours on 20/21.12.2026, 8 full gates ran and 6 went red; 4 of those 6 had ZERO assertion failures. They
// were only file-level `testTimeoutFailure` at 600 s or `cancelled` files on a loaded 8-core Mac, and each one forced
// a full rerun from zero (45 to 95 minutes). A file that times out or is cancelled under load says nothing about the
// code until it has run alone. So:
//  - a file that ended as a TIMEOUT (`testTimeoutFailure`), was CANCELLED (`cancelledByParent`), or was in flight when
//    the run was killed as HUNG, is run ONCE more, alone (concurrency 1), at the end of the same run;
//  - a file with ANY real failure (a `not ok` whose failureType is not a timeout or a cancel) is never retried and
//    keeps the run red, whatever else happened in that file;
//  - a file the last-resort cap stopped is not retried (the run is out of time by definition).
// The first failure stays in the output: the retry only adds a run, it never rewrites what the first one printed.
//
// Note on the 600 s: in node 22 the run's `timeout` (TILL_TEST_TIMEOUT_MS) applies to each FILE as a whole (the
// file-level test), not to each test inside it, and a node --test child gets no per-test timeout from it. Measured
// 21.12.2026 with run() and with `node --test --test-timeout`. A file that takes 433 s on a quiet box therefore hits
// the 600 s budget at two-at-a-time under load. The retry gets a longer budget (TILL_TEST_RETRY_TIMEOUT_MS, default
// twice the per-file one), because it exists to give exactly that file the room it lacked.
//
// Settings: TILL_TEST_LOAD_RETRY (default 1 = on, 0 = off), TILL_TEST_RETRY_TIMEOUT_MS (default 2 x the per-file
// timeout). Pure: `test/scripts/load-retry.test.mjs` tests the rules on records, without running a suite.

/** failureTypes that mean "the machine was too busy", not "the code is wrong". */
export const LOAD_FAILURE_TYPES = new Set(['testTimeoutFailure', 'cancelledByParent']);
/** failureTypes that only repeat a child's failure (the parent of a failed subtest): they decide nothing alone. */
export const NEUTRAL_FAILURE_TYPES = new Set(['subtestsFailed']);

/** @param {string | undefined} value @returns {number | null} */
function positive(value) {
  if (value === undefined || !/^[1-9]\d*$/.test(value.trim())) return null;
  return Number(value.trim());
}

/** @param {Record<string, string | undefined>} env */
export function loadRetryEnabled(env) {
  return (env.TILL_TEST_LOAD_RETRY ?? '1').trim() !== '0';
}

/** @param {Record<string, string | undefined>} env @param {number} perFileMs */
export function retryTimeoutMs(env, perFileMs) {
  return positive(env.TILL_TEST_RETRY_TIMEOUT_MS) ?? perFileMs * 2;
}

/**
 * One file's record from `scripts/lib/run-files.mjs`: whether node reported the file passed, the failureTypes of
 * every non-TODO failure inside it (the file-level one included), and its wall time.
 * @typedef {{ file: string, passed: boolean, types: string[], ms: number }} FileRecord
 */

/**
 * @typedef {{ kind: 'pass' }
 *   | { kind: 'load', reason: string }
 *   | { kind: 'real', reason: string }} FileOutcome
 */

/**
 * @param {FileRecord} record
 * @returns {FileOutcome}
 */
export function outcomeOf(record) {
  const types = record.types ?? [];
  if (record.passed && types.length === 0) return { kind: 'pass' };
  const real = types.filter((t) => !LOAD_FAILURE_TYPES.has(t) && !NEUTRAL_FAILURE_TYPES.has(t));
  if (real.length > 0) return { kind: 'real', reason: [...new Set(real)].join(', ') };
  if (types.includes('testTimeoutFailure')) return { kind: 'load', reason: `timed out after ${Math.round((record.ms ?? 0) / 1000)}s` };
  if (types.includes('cancelledByParent')) return { kind: 'load', reason: 'cancelled' };
  // Failed with nothing but "a subtest failed" (or nothing at all): no failure we can name, so not a load symptom.
  return { kind: 'real', reason: types.length > 0 ? types.join(', ') : 'failed without a failure type' };
}

/**
 * Sort the files of one pass by what happened to them.
 * @param {string[]} files the files this pass was given
 * @param {{ records: Map<string, FileRecord>, seen: Set<string>, killed: 'hung' | 'cap' | null }} pass
 * @returns {{ passed: string[], real: { file: string, reason: string }[], load: { file: string, reason: string }[], notStarted: string[] }}
 *   notStarted: files a HUNG run never reached (they get a fresh pass, not a retry); empty unless killed = 'hung'
 */
export function classifyPass(files, pass) {
  /** @type {string[]} */ const passed = [];
  /** @type {{ file: string, reason: string }[]} */ const real = [];
  /** @type {{ file: string, reason: string }[]} */ const load = [];
  /** @type {string[]} */ const notStarted = [];
  for (const file of files) {
    const record = pass.records.get(file);
    if (record) {
      const outcome = outcomeOf(record);
      if (outcome.kind === 'pass') passed.push(file);
      else (outcome.kind === 'load' ? load : real).push({ file, reason: outcome.reason });
      continue;
    }
    if (pass.killed === 'hung') {
      if (pass.seen.has(file)) load.push({ file, reason: 'in flight when the run was killed as hung' });
      else notStarted.push(file);
    } else if (pass.killed === 'cap') {
      real.push({ file, reason: pass.seen.has(file) ? 'stopped by the last-resort cap' : 'not run: the last-resort cap stopped the run' });
    } else {
      real.push({ file, reason: 'no result: the run ended without reporting this file' });
    }
  }
  return { passed, real, load, notStarted };
}

/**
 * The verdict of a retry: which first-run load failures passed alone, and which still fail (with both reasons).
 * @param {{ file: string, reason: string }[]} load the files that were retried, with their first-run reason
 * @param {ReturnType<typeof classifyPass>} retry the classified retry pass
 */
export function retryVerdict(load, retry) {
  const passedAlone = new Set(retry.passed);
  /** @type {Map<string, string>} */
  const why = new Map();
  for (const r of [...retry.real, ...retry.load]) why.set(r.file, r.reason);
  for (const f of retry.notStarted) why.set(f, 'not run: the retry was killed as hung');
  return {
    recovered: load.filter((l) => passedAlone.has(l.file)),
    stillFailing: load.filter((l) => !passedAlone.has(l.file)).map((l) => ({ file: l.file, reason: `${l.reason}; alone: ${why.get(l.file) ?? 'no result'}` })),
  };
}
