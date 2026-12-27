// The small second run after a red cloud gate (D322, owner 22.12.2026: "in case some tests fail, that we don't always
// run the full gate again, but only like redo the stuff that led to errors").
//
// THE RED RUN. `npm run gate:cloud` runs every stage even after a red one (TILL_GATE_CLOUD_RED=all, the default), so one
// night names every failure, and writes its result as a branch, `claude/gate-night/<tree>`: one commit with the tested
// tree, the tested commit as its one parent, and the result as its message (`redMessage`). It holds stage names and test
// file names only, never test output.
//
// THE SECOND RUN. `npm run gate:cloud -- --after` on the fixed develop tip (`--after <commit or tree>` names the red run;
// it must be the newest one of this history, which is taken without a value) runs:
//  - typecheck, check:style and the website in full (minutes);
//  - the node suites that failed, and those the diff since the red tree can reach (`selectTests`, the same selection
//    every landing on develop passes: the convention suites, the area's suites, every suite that names a changed
//    file, itself or through a test helper);
//  - the Studio tests that failed, the Studio audit tests, and `vitest related` to every changed source file;
//  - every stage the red run did not finish, in full.
// Green, it writes a normal receipt with an `after` block naming the red run, the full run it rests on and the size of
// the diff. That receipt counts for develop like a full one. It NEVER counts for staging or main (`receiptDecision`).
// Red again, it writes the next result, and the next second run builds on that.
//
// WHAT IT CANNOT SEE. A suite the selection does not reach is taken from the red run, where it passed on the older tree.
// That is the strength of a landing on develop, not of a full gate, so the chain is short: the next night is full again.
//
// THE LIMITS, each ending in the full run, with the reason printed (D172):
//  - the full run the chain rests on is older than TILL_GATE_REPAIR_MAX_HOURS (default 48);
//  - TILL_GATE_REPAIR_MAX_STEPS second runs since it were red in a row (default 2; 0 turns second runs off);
//  - more than TILL_GATE_REPAIR_MAX_ENGINE_FILES changed files under src/ and bin/ since the red run (default 25: that is a landing, not a
//    repair);
//  - the diff touches what runs the tests: scripts/, .githooks/, a package.json or lockfile, a tsconfig, the vite or
//    vitest config, the Studio test setup;
//  - no red run of this history contains every other one (a merge of a red branch), or its result cannot be read. A red
//    run that left no result (`stop`, no push) prints that the next run goes without --after.
// A limit that is not a whole number reads as 0, the strictest value, with a warning.
//
// Unit-tested in `test/scripts/red-run.test.mjs`.

import { isSha } from './cloud-receipt.mjs';
import { fastPhases, needlesFor, referencesAny, selectTests } from './push-gate.mjs';

export const RED_HEADER = 'till gate red v1';
export const RED_VERSION = 1;
export const RED_BRANCH_PREFIX = 'refs/heads/claude/gate-night/';
/** Where a fetched result is kept locally (never under refs/heads, never pushed). */
export const RED_LOCAL_PREFIX = 'refs/till/gate-night/';
export const RED_SETTING = 'TILL_GATE_CLOUD_RED';
export const MAX_HOURS_SETTING = 'TILL_GATE_REPAIR_MAX_HOURS';
export const MAX_STEPS_SETTING = 'TILL_GATE_REPAIR_MAX_STEPS';
export const MAX_ENGINE_FILES_SETTING = 'TILL_GATE_REPAIR_MAX_ENGINE_FILES';

/**
 * The stages of a cloud gate, in order: together they are `npm run gate:unlocked` and the website build. The test pins
 * them to package.json, so a stage added there cannot be missed here.
 * @type {ReadonlyArray<{ name: StageName, steps: ReadonlyArray<ReadonlyArray<string>> }>}
 */
export const STAGES = [
  { name: 'typecheck', steps: [['run', 'typecheck']] },
  { name: 'style', steps: [['run', 'check:style']] },
  { name: 'node', steps: [['test']] },
  { name: 'studio', steps: [['run', 'gate:studio']] },
  { name: 'web', steps: [['run', 'build', '--prefix', 'web'], ['run', 'check:aeo', '--prefix', 'web']] },
];

/**
 * @typedef {'typecheck' | 'style' | 'node' | 'studio' | 'web'} StageName
 * @typedef {'ok' | 'failed' | 'unknown'} StageState `unknown`: not run, or it ended without naming every failure
 * @typedef {{ fullTree: string, fullCommit: string, fullAt: string, steps: number }} Chain
 *   the last FULL run this one rests on (itself, for a full run) and the second runs since
 * @typedef {{ version: number, tree: string, commit: string, startedAt: string, finishedAt: string, durationSec: number,
 *   stages: Record<StageName, StageState>, node: string[], studio: string[], chain: Chain }} RedResult
 *   `node`, `studio`: the failed test files of a stage that is `failed`
 */

/**
 * TILL_GATE_CLOUD_RED: `all` (default) runs every stage even after a red one and writes the result; `stop` ends at the
 * first red stage and writes none, as before. Unknown: `all`.
 * @param {Record<string, string | undefined>} env @returns {{ value: 'all' | 'stop', warning: string | null }}
 */
export function redSetting(env) {
  const raw = (env[RED_SETTING] ?? '').trim().toLowerCase();
  if (raw === 'stop') return { value: 'stop', warning: null };
  if (raw === '' || raw === 'all') return { value: 'all', warning: null };
  return { value: 'all', warning: `${RED_SETTING}=${JSON.stringify(raw)} is not all or stop: read as all` };
}

/** @param {Record<string, string | undefined>} env @param {string} name @param {number} fallback @param {string[]} warnings */
function limit(env, name, fallback, warnings) {
  const raw = (env[name] ?? '').trim();
  if (raw === '') return fallback;
  if (/^\d+$/.test(raw)) return Number(raw);
  warnings.push(`${name}=${JSON.stringify(raw)} is not a whole number: read as 0`);
  return 0;
}

/** @param {Record<string, string | undefined>} env */
export function repairLimits(env) {
  /** @type {string[]} */
  const warnings = [];
  return {
    hours: limit(env, MAX_HOURS_SETTING, 48, warnings),
    steps: limit(env, MAX_STEPS_SETTING, 2, warnings),
    engineFiles: limit(env, MAX_ENGINE_FILES_SETTING, 25, warnings),
    warnings,
  };
}

/**
 * The result a test runner wrote (TILL_TEST_RESULT_FILE, TILL_STUDIO_RESULT_FILE) and its exit code, as a stage state.
 * A red stage is `failed` only when the runner finished and named at least one file; anything else is `unknown`, and an
 * unknown stage runs in full again.
 * @param {boolean} ok @param {any} report the parsed file, or null
 * @returns {{ state: StageState, failed: string[] }}
 */
export function stageResult(ok, report) {
  if (ok) return { state: 'ok', failed: [] };
  const failed = report && report.complete === true && Array.isArray(report.failed) ? report.failed.filter((/** @type {unknown} */ f) => typeof f === 'string') : [];
  return failed.length > 0 ? { state: 'failed', failed: [...new Set(failed)].sort() } : { state: 'unknown', failed: [] };
}

/** @param {RedResult} result */
export function redMessage(result) {
  return `${RED_HEADER}\n\n${JSON.stringify(result, null, 2)}\n`;
}

const NODE_TEST = /^test\/(?:[\w-]+\/)?[\w.-]+\.test\.mjs$/;
const STUDIO_TEST = /^src\/(?:[\w.-]+\/)*[\w.-]+\.test\.tsx?$/;
/** @param {unknown} list @param {RegExp} shape */
const names = (list, shape) => Array.isArray(list) && list.every((f) => typeof f === 'string' && shape.test(f) && !f.includes('..'));

/**
 * Reads a result back (a raw commit or its message). Null when this version does not understand it or a field is not
 * what a runner writes: a result decides what is NOT run, so a doubtful one is no result.
 * @param {string} text @returns {RedResult | null}
 */
export function parseRed(text) {
  const at = text.indexOf(RED_HEADER);
  if (at < 0) return null;
  const body = text.slice(at + RED_HEADER.length);
  /** @type {any} */
  let r;
  try {
    r = JSON.parse(body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1));
  } catch {
    return null;
  }
  if (r?.version !== RED_VERSION || !isSha(r.tree) || !isSha(r.commit)) return null;
  if (!isSha(r.chain?.fullTree) || !isSha(r.chain?.fullCommit) || !Number.isInteger(r.chain?.steps) || r.chain.steps < 0) return null;
  if (typeof r.chain.fullAt !== 'string' || Number.isNaN(Date.parse(r.chain.fullAt))) return null;
  for (const { name } of STAGES) if (!['ok', 'failed', 'unknown'].includes(r.stages?.[name])) return null;
  if (!names(r.node, NODE_TEST) || !names(r.studio, STUDIO_TEST)) return null;
  // A stage marked failed must name what failed.
  if (r.stages.node === 'failed' && r.node.length === 0) return null;
  if (r.stages.studio === 'failed' && r.studio.length === 0) return null;
  return r;
}

/** The changed files that change how tests run: a second run cannot rest on an older run then. */
const RUNNER = [
  /^scripts\//,
  /^\.githooks\//,
  /(^|\/)(package|package-lock|npm-shrinkwrap)\.json$/,
  /(^|\/)tsconfig[^/]*\.json$/,
  /(^|\/)(vite|vitest)\.config\.[cm]?[jt]s$/,
  /^app\/src\/test-setup\.ts$/,
  /(^|\/)\.(npmrc|nvmrc|node-version)$/,
];

/** @param {string} path */
export function changesTheRunner(path) {
  return RUNNER.some((re) => re.test(path));
}

const SOURCE = /\.(ts|tsx|js|jsx|mjs)$/;

/**
 * The changed paths plus every test helper that names one of them, or a helper already taken: a suite that reaches a
 * changed module only through its helper is selected too (critic r2 of D322, N5).
 * @param {string[]} paths @param {string[]} helpers @param {(file: string) => string} readSource
 */
export function withHelpers(paths, helpers, readSource) {
  /** @type {Set<string>} */
  const taken = new Set();
  let from = paths;
  while (from.length > 0) {
    const needles = needlesFor(from.filter((p) => p.startsWith('src/') || p.startsWith('bin/') || p.startsWith('test/')));
    from = needles.length === 0 ? [] : helpers.filter((h) => !taken.has(h) && referencesAny(readSource(h), needles));
    for (const h of from) taken.add(h);
  }
  return [...new Set([...paths, ...taken])];
}

/**
 * What a second run runs, or why it must be the full one.
 * @param {{ red: RedResult, paths: string[] | null, contained: boolean, nodeTests: string[],
 *   testHelpers: string[], readSource: (file: string) => string, studioAudit: string[], exists: (path: string) => boolean, nowMs: number,
 *   env: Record<string, string | undefined> }} input
 *   `paths`: changed between the red tree and this one, repository-relative (null: git could not say); `contained`: the
 *   red commit is in this commit's history; `testHelpers`: the modules under test/ that are no suites; `studioAudit`: relative to app/
 * @returns {{ ok: false, reason: string } | { ok: true, node: 'all' | string[], studio: 'all' | { files: string[], related: string[] },
 *   chain: Chain, gone: string[] }}
 *   `gone`: failed test files that no longer exist
 */
export function planRepair({ red, paths, contained, nodeTests, testHelpers, readSource, studioAudit, exists, nowMs, env }) {
  const no = (/** @type {string} */ reason) => ({ ok: /** @type {const} */ (false), reason });
  const limits = repairLimits(env);
  if (!contained) return no(`the red commit ${red.commit.slice(0, 10)} is not in this commit's history`);
  if (paths === null) return no('git could not list what changed since the red run');
  if (red.chain.steps + 1 > limits.steps) return no(`${red.chain.steps} second run(s) since the last full one (${MAX_STEPS_SETTING}=${limits.steps})`);
  const hours = (nowMs - Date.parse(red.chain.fullAt)) / 3_600_000;
  if (!(hours >= 0 && hours <= limits.hours)) return no(`the last full run is ${Math.round(hours)} h old (${MAX_HOURS_SETTING}=${limits.hours})`);
  const runner = paths.filter(changesTheRunner);
  if (runner.length > 0) return no(`the change touches what runs the tests: ${runner.slice(0, 3).join(', ')}${runner.length > 3 ? ', ...' : ''}`);
  const engine = paths.filter((p) => p.startsWith('src/') || p.startsWith('bin/'));
  if (engine.length > limits.engineFiles) return no(`${engine.length} engine files changed (${MAX_ENGINE_FILES_SETTING}=${limits.engineFiles})`);

  const gone = [...red.node.filter((f) => !exists(f)), ...red.studio.map((f) => `app/${f}`).filter((f) => !exists(f))];
  const node =
    red.stages.node === 'unknown'
      ? /** @type {const} */ ('all')
      : [...new Set([...red.node.filter(exists), ...selectTests(withHelpers(paths, testHelpers, readSource), nodeTests, readSource)])].sort();
  const phases = fastPhases(paths);
  const studio =
    red.stages.studio === 'unknown' || phases.appAll
      ? /** @type {const} */ ('all')
      : {
          files: [...new Set([...red.studio.filter((f) => exists(`app/${f}`)), ...studioAudit])].sort(),
          // Studio modules import engine modules too, so a changed engine source is followed as well.
          related: paths
            .filter((p) => exists(p) && ((p.startsWith('app/src/') && /\.(ts|tsx|js|jsx|mjs|css)$/.test(p)) || (p.startsWith('src/') && SOURCE.test(p))))
            .map((p) => (p.startsWith('app/') ? p.slice('app/'.length) : `../${p}`))
            .sort(),
        };
  return { ok: true, node, studio, chain: { ...red.chain, steps: red.chain.steps + 1 }, gone };
}

/** One line per part of a plan, for `--check` and the log. @param {Extract<ReturnType<typeof planRepair>, { ok: true }>} plan @param {number} nodeTotal */
export function describePlan(plan, nodeTotal) {
  return [
    'typecheck, check:style and the website: in full',
    plan.node === 'all' ? 'node suites: all (the red run did not finish them)' : `node suites: ${plan.node.length} of ${nodeTotal}`,
    plan.studio === 'all'
      ? 'Studio tests: all'
      : `Studio tests: ${plan.studio.files.length} named file(s)${plan.studio.related.length > 0 ? `, and those related to ${plan.studio.related.length} changed file(s)` : ''}`,
    ...(plan.gone.length > 0 ? [`failed before, no longer there: ${plan.gone.join(', ')}`] : []),
  ];
}
