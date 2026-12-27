// Pure planning logic for the pre-push gate (`scripts/pre-push-gate.mjs`).
//
// No git and no filesystem in here: every input is passed in, so the rules are unit-tested in
// `test/scripts/push-gate.test.mjs` instead of being discovered on a slow push.
//
// THE MODEL (D322, 22.12.2026, amending D136):
//  - `staging` and `main` (promotion): the FULL gate, blocking. A tree that already passed it is not
//    run again.
//  - `develop`, every change, the ENGINE included: a FAST lane runs what the change can break directly. The
//    full gate follows once a night in a cloud session of its own (TILL_GATE_DEVELOP=before: an engine change
//    waits for the full gate, as under D136; TILL_GATE_DEVELOP_FULL=local: the full gate runs here after a push).
//  - A change set that cannot be computed is always FULL.

import { createHash } from 'node:crypto';
import { BRANCH_SETTING, CLOUD_RECEIPT_SETTING, PLATFORM_SETTING, SIGNED_SETTING, branchSetting, enumSetting, platformSetting, receiptMode, signedSetting } from './cloud-receipt.mjs';

export const DEVELOP_REF = 'refs/heads/develop';
export const PROMOTION_REFS = ['refs/heads/staging', 'refs/heads/main'];
export const PROTECTED_REFS = [DEVELOP_REF, ...PROMOTION_REFS];

/** Suites that guard docs, planning facts and conventions (they scan app/, docs/ and the rest). */
export const CONVENTION_DIRS = ['test/style/', 'test/planning/', 'test/specs/', 'test/guidance/'];

/** The engine: the money path, its CLI and the dependencies and compiler settings it runs on. */
const ENGINE_PREFIXES = ['src/', 'bin/'];
const ENGINE_FILES = ['package.json', 'package-lock.json', 'tsconfig.json'];

/** Studio files `vitest related` can follow through the module graph. */
const APP_SOURCE = /\.(ts|tsx|js|jsx|mjs|css)$/;

/** @param {string} sha */
export function isZeroSha(sha) {
  return !/[^0]/.test(sha);
}

/**
 * The lines git writes to a pre-push hook's stdin: `<local ref> <local sha> <remote ref> <remote sha>`.
 * @param {string} text
 */
export function parsePushLines(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [localRef = '', localSha = '', remoteRef = '', remoteSha = ''] = line.split(/\s+/);
      return { localRef, localSha, remoteRef, remoteSha };
    });
}

/**
 * The updates the gate judges: pushes to a protected branch that are not branch deletions.
 * @param {ReturnType<typeof parsePushLines>} updates
 */
export function gatedUpdates(updates) {
  return updates.filter((u) => PROTECTED_REFS.includes(u.remoteRef) && !isZeroSha(u.localSha));
}

/**
 * What kind of path this is.
 *  - `engine`: `src/`, `bin/`, root `package.json`/`package-lock.json`/`tsconfig.json`.
 *  - `app`: the Studio (`app/`).
 *  - `web`: the website (`web/`, markdown included: it is site content).
 *  - `docs`: documentation no build consumes (`docs/`, `site-docs/`, markdown outside code roots).
 *  - `other`: tests, scripts, hooks, brand assets, tooling config.
 * @param {string} path
 * @returns {'engine' | 'app' | 'web' | 'docs' | 'other'}
 */
export function classifyPath(path) {
  if (ENGINE_FILES.includes(path) || ENGINE_PREFIXES.some((p) => path.startsWith(p))) return 'engine';
  if (path.startsWith('app/')) return 'app';
  if (path.startsWith('web/')) return 'web';
  if (path.startsWith('docs/') || path.startsWith('site-docs/')) return 'docs';
  const codeRoot = ['test/', 'scripts/', 'ops/', 'packaging/', '.githooks/', '.github/', '.claude/'];
  if (path.endsWith('.md') && !codeRoot.some((p) => path.startsWith(p))) return 'docs';
  return 'other';
}

/** D322: when an engine change to develop meets the full gate. */
export const DEVELOP_GATE_SETTING = 'TILL_GATE_DEVELOP';
/** D322: which machine runs develop's full gate. */
export const DEVELOP_FULL_SETTING = 'TILL_GATE_DEVELOP_FULL';

/**
 * D322 (owner, 22.12.2026): land first, gate after. `after` (default): an engine change to develop takes the fast lane
 * like every other change. `before`: it waits for the full gate, as under D136. An unknown value reads as `before`.
 * @param {Record<string, string | undefined>} env
 */
export function developGate(env) {
  return enumSetting(env, DEVELOP_GATE_SETTING, { values: /** @type {const} */ (['after', 'before']), fallback: 'after', closed: 'before' });
}

/**
 * D322: `cloud` (default): this machine never runs the long suite for develop. The nightly cloud session does, and the
 * background job here only takes over its receipt. `local`: the background job runs the full gate here after a push, as
 * before. An unknown value reads as `local`.
 * @param {Record<string, string | undefined>} env
 */
export function developFull(env) {
  return enumSetting(env, DEVELOP_FULL_SETTING, { values: /** @type {const} */ (['cloud', 'local']), fallback: 'cloud', closed: 'local' });
}

/**
 * D322 (critic r1, M3): why this machine would refuse every nightly receipt, or null when one can count. Where it would,
 * waiting for the night waits for ever, so the full gate runs here instead. The night runs on Linux and can push its
 * receipt only as a branch.
 * @param {Record<string, string | undefined>} env @param {string} platform `process.platform`
 */
export function nightRefusedBy(env, platform) {
  if (receiptMode(env) !== 'accept') return `${CLOUD_RECEIPT_SETTING}=ignore`;
  if (branchSetting(env).value !== 'accept') return `${BRANCH_SETTING}=ignore`;
  if (signedSetting(env).value !== 'off') return `${SIGNED_SETTING}=on`;
  if (platformSetting(env).value === 'same' && platform !== 'linux') return `${PLATFORM_SETTING}=same`;
  return null;
}

/**
 * Whether develop's full gate is the night's (true) or this machine's.
 * @param {Record<string, string | undefined>} env @param {string} platform
 */
export function gatedByNight(env, platform) {
  return developFull(env).value === 'cloud' && nightRefusedBy(env, platform) === null;
}

/**
 * The lane for one push. `null` paths (the change set could not be computed) is always `full`, and so is every push to
 * staging and main.
 * @param {string[] | null} paths
 * @param {string} remoteRef
 * @param {Record<string, string | undefined>} [env]
 * @returns {'none' | 'fast' | 'full'}
 */
export function planLane(paths, remoteRef, env = {}) {
  if (paths === null) return 'full';
  if (paths.length === 0) return 'none';
  if (remoteRef !== DEVELOP_REF) return 'full';
  if (developGate(env).value === 'before' && paths.some((p) => classifyPath(p) === 'engine')) return 'full';
  return 'fast';
}

/**
 * D322: the develop commits whose tree has a receipt, newest first, so a nightly receipt counts although later pushes
 * moved the tip on. The caller reads them in order until one is accepted (critic r1, L1). `commits`: newest first, only
 * those that contain develop-green.
 * @param {Array<{ sha: string, tree: string }>} commits
 * @param {Array<{ tree: string, carrier: 'tag' | 'branch' }>} receipts
 * @param {boolean} branches whether receipt branches count (TILL_GATE_CLOUD_RECEIPT_BRANCH=accept)
 */
export function commitsWithReceipt(commits, receipts, branches) {
  const trees = new Set(receipts.filter((r) => r.carrier === 'tag' || branches).map((r) => r.tree));
  return commits.filter((c) => trees.has(c.tree));
}

/**
 * D245 (23.11.2026): develop-green moves on without a full gate when everything that changed since the
 * last green commit is documentation (`docs`). Each of those pushes already passed the fast lane, which
 * runs the convention suites and every suite that reads a changed path, so the full gate would re-test
 * an engine, a Studio and a website nobody touched (about 18 minutes per docs push, measured
 * 23.11.2026). Only the ref moves: no tree is recorded green, so staging and main still run their full
 * gate. Setting: `TILL_GATE_DOCS_INHERIT=0` turns it off, and every push gets the full gate again.
 * @param {string[] | null} paths the paths changed between develop-green and the tip; null = unknown
 * @param {Record<string, string | undefined>} env
 */
export function canInheritGreen(paths, env) {
  if (env.TILL_GATE_DOCS_INHERIT === '0') return false;
  if (paths === null) return false;
  return paths.every((p) => classifyPath(p) === 'docs');
}

/** The lock label of the background full gate (D279 preemption keys on it). */
export const BACKGROUND_LABEL = 'background full gate';

/**
 * D279 (17.12.2026): whether a gate waiting for the lock stops the holder. Only a blocking push to develop stops only
 * the BACKGROUND gate: nobody waits on that one, and the push queues its own background run for the newer tip, which
 * contains the older commit, so nothing goes untested for long. Before this a push could wait out a whole background
 * run (up to 40 minutes) for a verdict the next run replaces anyway. A hand-run `npm run gate` and a promotion never
 * preempt (they queue no new background run). Setting: `TILL_GATE_PREEMPT=0` turns it off.
 * @param {{ label?: string } | null} owner the lock holder
 * @param {boolean} waiterQueuesBackground the waiter is a push to develop that will queue a background run
 * @param {Record<string, string | undefined>} env
 */
export function preemptsHolder(owner, waiterQueuesBackground, env) {
  if (env.TILL_GATE_PREEMPT === '0') return false;
  return waiterQueuesBackground && owner?.label === BACKGROUND_LABEL;
}

/**
 * D279 (17.12.2026): the trees that passed the FULL gate and the website build, newest first, each once. `cacheText`
 * is the green cache (`<tree> <kind> <iso>` per line, oldest first).
 * @param {string} cacheText
 * @param {number} [limit]
 */
export function fullGreenTrees(cacheText, limit = 30) {
  /** @type {Map<string, Set<string>>} */
  const kinds = new Map();
  /** @type {string[]} */
  const order = [];
  for (const line of cacheText.split('\n')) {
    const [tree, kind] = line.split(' ');
    if (!tree || !kind) continue;
    if (!kinds.has(tree)) kinds.set(tree, new Set());
    kinds.get(tree)?.add(kind);
    order.push(tree);
  }
  /** @type {string[]} */
  const out = [];
  for (let i = order.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const tree = order[i];
    if (out.includes(tree)) continue;
    if (satisfiedByCache('full', kinds.get(tree) ?? new Set())) out.push(tree);
  }
  return out;
}

/**
 * D279: a push to develop that would need the full gate needs only the fast lane when its tree differs from a tree
 * that already passed the full gate in DOCUMENTATION alone. The common case: a branch that passed is rebased onto a
 * develop that moved by other sessions' docs commits, and used to pay a second full gate (about 40 minutes) for
 * code that already passed. The fast lane still runs the convention suites over those docs paths. Same switch as
 * D245: `TILL_GATE_DOCS_INHERIT=0` turns it off.
 * @param {Array<{ tree: string, paths: string[] | null }>} deltas each green tree and the paths that differ from the pushed tree
 * @param {Record<string, string | undefined>} env
 * @returns {{ tree: string, paths: string[] } | null}
 */
export function docsOnlyFromGreen(deltas, env) {
  for (const { tree, paths } of deltas) {
    if (paths && paths.length > 0 && canInheritGreen(paths, env)) return { tree, paths };
  }
  return null;
}

/**
 * D245, amended by D279 (17.12.2026): the background gate passes on only the test limits the pusher set itself. It
 * used to force its own (a 10-minute per-test timeout, two files at a time, a 40-minute wall), and the 40-minute wall
 * was exactly what killed healthy full runs under load. The patient defaults now live in
 * `scripts/lib/test-limits.mjs`, the same for every gate, and the runner stops a run only when it goes silent.
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string>}
 */
export function backgroundTestEnv(env) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const key of ['TILL_TEST_TIMEOUT_MS', 'TILL_TEST_CONCURRENCY', 'TILL_TEST_WALL_MS', 'TILL_TEST_IDLE_MS']) {
    const value = env[key];
    if (value !== undefined && value !== '') out[key] = value;
  }
  return out;
}

/** The full gate's default Node heap in MB. See `gateHeapEnv`. */
export const GATE_HEAP_MB = 4096;

/**
 * The Node heap of every full gate (`npm run gate`: blocking, background or run by hand). Node's own default is
 * about 2 GB on an 8 GB Mac, and the Studio type check (`tsc -b`) sits right at it: on 08.12.2026 a background
 * gate went red on "JavaScript heap out of memory" with every one of its 12'612 node tests green, while the same
 * tree passed on the next run. Measured the same day (`tsc -b --force --extendedDiagnostics`, 716'275 lines): 2'110 MB
 * of heap against Node's limit of 2'096 MB, so the run passes or dies by a few megabytes. The default leaves it
 * about twice what it needs.
 *
 * Setting (D172): `TILL_GATE_HEAP_MB`, default `GATE_HEAP_MB`. `0` leaves Node's own default. A
 * `--max-old-space-size` the caller already put into `NODE_OPTIONS` wins, and every other flag there is kept.
 * @param {Record<string, string | undefined>} env
 * @returns {Record<string, string>} the variables to lay over the gate's environment (empty = change nothing)
 */
export function gateHeapEnv(env) {
  const current = (env.NODE_OPTIONS ?? '').trim();
  if (/--max[-_]old[-_]space[-_]size/.test(current)) return {};
  const asked = (env.TILL_GATE_HEAP_MB ?? '').trim();
  if (asked === '0') return {};
  const mb = /^[1-9]\d*$/.test(asked) ? asked : String(GATE_HEAP_MB);
  return { NODE_OPTIONS: `${current} --max-old-space-size=${mb}`.trim() };
}

/** @param {'none' | 'fast' | 'full'} a @param {'none' | 'fast' | 'full'} b */
export function stricterLane(a, b) {
  const rank = { none: 0, fast: 1, full: 2 };
  return rank[b] > rank[a] ? b : a;
}

/**
 * What the fast lane runs for a change set.
 *  - `node`: the dist build and the selected node suites, for anything outside `web/` (the
 *    convention suites scan app/ and docs/ too).
 *  - `appTypecheck` + `appTests`: `tsc -b` and `vitest related` on the changed Studio sources; when a
 *    Studio file is not a source (a package.json, a config) `appAll` runs the whole Studio suite.
 *  - `web`: the website build and check:aeo, for `web/` and `brand/` (the site reads the tokens).
 * @param {string[]} paths
 */
export function fastPhases(paths) {
  const app = paths.filter((p) => p.startsWith('app/'));
  return {
    node: paths.some((p) => !p.startsWith('web/')),
    appTypecheck: app.length > 0,
    appTests: app.filter((p) => APP_SOURCE.test(p)).map((p) => p.slice('app/'.length)),
    appAll: app.some((p) => !APP_SOURCE.test(p)),
    web: paths.some((p) => p.startsWith('web/') || p.startsWith('brand/')),
  };
}

/**
 * D322: the needles of an engine module or a test file. The generic ones (`'src'`, `'core'`, `'test'`) took about 310
 * suites for any engine file and 440 for any test file, and still missed the suites that import the module, because
 * those name its build (`dist/core/banking/camt.js`). So: the module as the source and as the build spell it, and for a
 * test file its own path. Null for every other path.
 * @param {string} path
 */
function aimedNeedles(path) {
  if (path.startsWith('test/')) return [path, `/${path.split('/').pop() ?? ''}`];
  if (!path.startsWith('src/')) return null;
  const module = path.slice('src/'.length).replace(/\.ts$/, '');
  return [path, `dist/${module}.js`, `/${module}.js`, `'${module}`, `/${module.split('/').pop() ?? ''}.ts`];
}

/**
 * Areas whose suites live under another name (critic r1, M5).
 * @type {Record<string, string[]>}
 */
const AREA_SUITES = { group: ['konzern'], intercompany: ['konzern'], store: ['core', 'upgrade'], secrets: ['access', 'instance'] };

/**
 * D322: the suites of the area an engine module belongs to: `src/core/banking/camt.ts` -> `test/banking/`,
 * `src/api/rest.ts` -> `test/api/`. A directory that does not exist picks nothing.
 * @param {string[]} paths
 */
export function areaDirs(paths) {
  /** @type {Set<string>} */
  const dirs = new Set();
  for (const path of paths) {
    const parts = path.split('/');
    if (parts[0] !== 'src') continue;
    const area = parts[1] === 'core' ? parts[2] : parts[1];
    if (!area || parts.length <= (parts[1] === 'core' ? 3 : 2)) continue;
    for (const name of AREA_SUITES[area] ?? [area]) dirs.add(`test/${name}/`);
  }
  return [...dirs];
}

/**
 * Strings that give away a test reading one of the changed paths: every directory prefix
 * (`docs/`, `docs/planning/`), every segment as a quoted word (`'docs'`, which catches
 * `join(ROOT, 'docs', 'planning')`), and the file name itself.
 * @param {string[]} paths
 */
export function needlesFor(paths) {
  /** @type {Set<string>} */
  const needles = new Set();
  for (const path of paths) {
    const aimed = aimedNeedles(path);
    if (aimed) {
      for (const needle of aimed) needles.add(needle);
      continue;
    }
    const segments = path.split('/');
    const base = segments.pop() ?? '';
    let prefix = '';
    for (const segment of segments) {
      prefix += `${segment}/`;
      needles.add(prefix);
      for (const quote of ["'", '"', '`']) needles.add(`${quote}${segment}${quote}`);
    }
    if (base) needles.add(base);
  }
  return [...needles];
}

/**
 * True when a CODE line of `source` mentions a needle on a line that carries a string literal.
 * Comment lines are skipped (this repo writes block comments with a leading `*`), because most
 * mentions of `CLAUDE.md` in a suite are prose, not reads. A trailing comment on a code line can
 * still match; that only adds a suite, it never drops one.
 * @param {string} source
 * @param {string[]} needles
 */
export function referencesAny(source, needles) {
  for (const line of source.split('\n')) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
    if (!/['"`]/.test(line)) continue;
    if (needles.some((needle) => line.includes(needle))) return true;
  }
  return false;
}

/**
 * The node suites the fast lane runs: every convention suite, `test/web/` when the site changed,
 * the suites of a changed engine module's area (D322), every changed suite itself, and any other suite whose code
 * references a changed path.
 * @param {string[]} paths
 * @param {string[]} testFiles
 * @param {(file: string) => string} readSource
 */
export function selectTests(paths, testFiles, readSource) {
  const needles = needlesFor(paths);
  const dirs = [...CONVENTION_DIRS, ...areaDirs(paths), ...(fastPhases(paths).web ? ['test/web/'] : [])];
  const changed = new Set(paths);
  return testFiles.filter(
    (file) =>
      changed.has(file) || dirs.some((dir) => file.startsWith(dir)) || referencesAny(readSource(file), needles),
  );
}

/**
 * The cache kind of a passed fast lane. The lane runs what the CHANGE can reach, so its pass holds for this tree and this
 * change set only: a docs-only pass must not clear an engine change that ends on the same tree (critic r1, M4).
 * @param {string[]} paths
 */
export function fastKind(paths) {
  return `fast@${createHash('sha256').update([...new Set(paths)].sort().join('\0')).digest('hex').slice(0, 16)}`;
}

/**
 * Whether a tree's green records already cover a lane. `gate` is `npm run gate`; `web` is the website
 * build plus check:aeo; `fast@<change set>` is a passed fast lane (`fastKind`). The full gate and the website build together
 * cover everything the fast lane checks.
 * @param {'fast' | 'full'} lane
 * @param {Set<string>} kinds
 * @param {string[]} [paths] what the fast lane would check
 */
export function satisfiedByCache(lane, kinds, paths = []) {
  const full = kinds.has('gate') && kinds.has('web');
  return lane === 'full' ? full : full || kinds.has(fastKind(paths));
}

// ---- The background verdict and how it is reported. ----------------------------------------------
// A background run that could not provide its dependencies, or whose dependencies vanished while it
// ran, tested nothing: it is `untested` (shown as "not tested (environment)"), never `red`, and never
// moves `refs/till/develop-green` (30.09.2026: a docs-only commit was recorded RED on
// `sh: tsc: command not found`).

export const UNTESTED_LABEL = 'not tested (environment)';

/**
 * Critic LD-1: a dependency failure whose cause is the COMMIT (its own lockfile cannot be installed,
 * `provideDeps`'s `cause: 'commit'`) is red: the commit broke its own install, and a fresh checkout of
 * it fails the same way on any machine.
 * @param {{ depsOk: boolean, gateOk: boolean, depsIntactAfter?: boolean, depsCause?: 'commit' | 'environment' }} run
 * @returns {{ state: 'green' | 'red' | 'untested', moveGreen: boolean }}
 */
export function backgroundVerdict({ depsOk, gateOk, depsIntactAfter = true, depsCause = 'environment' }) {
  if (!depsOk) return { state: depsCause === 'commit' ? 'red' : 'untested', moveGreen: false };
  if (gateOk) return { state: 'green', moveGreen: true };
  if (!depsIntactAfter) return { state: 'untested', moveGreen: false };
  return { state: 'red', moveGreen: false };
}

/** @param {string | undefined} state */
export function stateLabel(state) {
  if (state === undefined) return 'none yet';
  if (state === 'untested') return UNTESTED_LABEL;
  if (state === 'red') return 'RED';
  return state;
}

/**
 * @typedef {{ state?: string, sha?: string, subject?: string, log?: string, at?: string, reason?: string,
 *   verdict?: Verdict }} GateStatus
 * @typedef {{ state: string, sha?: string, subject?: string, at?: string, log?: string }} Verdict
 */

/**
 * The last TESTED verdict (green or red) a status knows of, carried through later `running`,
 * `untested` and `skipped` statuses so an environment failure never hides a red develop.
 * @param {GateStatus} status @returns {Verdict | undefined}
 */
export function lastVerdict(status) {
  if (status.state === 'red' || status.state === 'green') {
    return { state: status.state, sha: status.sha, subject: status.subject, at: status.at, log: status.log };
  }
  return status.verdict;
}

/**
 * What a push prints about the last background run. Empty when there is nothing to say.
 * @param {GateStatus} status @returns {string[]}
 */
export function pushWarnings(status) {
  /** @type {string[]} */
  const lines = [];
  if (status.state === 'red') {
    lines.push(`pre-push: WARNING develop is RED since ${status.at}: ${status.subject}`);
    lines.push(`pre-push:         fix forward first. Log: ${status.log}`);
    return lines;
  }
  if (status.state === 'untested') {
    lines.push(`pre-push: WARNING develop is ${UNTESTED_LABEL} since ${status.at}: ${status.subject}`);
    lines.push(`pre-push:         the background gate could not run: ${status.reason ?? 'unknown'}. Log: ${status.log}`);
    lines.push('pre-push:         nothing was tested; run `npm run gate` on develop to get a verdict.');
  } else if (status.state === 'running') {
    lines.push(`pre-push: a background full gate is running for ${status.subject}`);
  }
  const verdict = status.verdict;
  if (verdict?.state === 'red') {
    if (lines.length > 0) {
      lines.push(`pre-push:         the last tested verdict is RED: ${verdict.subject}. Fix forward. Log: ${verdict.log}`);
    } else {
      // Critic LD-2: any other state (`skipped`, a push that never landed) still carries a red verdict.
      lines.push(`pre-push: WARNING the last tested verdict for develop is RED: ${verdict.subject}`);
      lines.push(`pre-push:         fix forward first. Log: ${verdict.log}`);
    }
  }
  return lines;
}
