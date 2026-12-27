// Cloud gate receipts (D308, owner 21.12.2026): pure rules, no git and no filesystem.
//
// WHY. The full gate takes 45 to 95 minutes on the owner's 8-core, 8 GB Mac and often times out under load. The
// cloud trial of 21.12.2026 (`docs/planning/cloud-gate-trial-2112.md`) ran `npm run gate:unlocked` in a Claude cloud
// session in about 55 minutes, with no hang and no timeout, once three conditions held: a non-root user (two tests
// make a folder read-only, which root ignores), gitleaks on PATH, and TZ=Europe/Zurich (a Studio test assumes the
// machine zone is the book zone). So a green cloud run on a pushed commit may stand in for the local long suite.
//
// THE RECEIPT. `npm run gate:cloud` (`scripts/gate-cloud.mjs`) writes an annotated tag at
// `refs/till/green-tree/<tree-sha>` that points at the tested commit, and pushes it to origin. The tag message is
// `RECEIPT_HEADER`, a blank line, then one JSON object (`buildReceipt`). It is keyed by the TREE, never the commit,
// so a rebase or a merge that ends on the same tree reuses it, exactly like the local green cache.
//
// THE HOOK. Where `scripts/pre-push-gate.mjs` would run the full gate (staging, main; develop only under
// TILL_GATE_DEVELOP=before since D322), it first looks for `refs/till/green-tree/<pushed tree>` on origin (`git ls-remote`). When a receipt exists
// for exactly that tree and `receiptDecision` accepts it, the long suite is skipped and the fast lane (style, the
// convention suites, the suites the change can reach) runs instead; the private-data scan and the download check
// run as always. The background gate on develop treats an accepted receipt as green and moves
// `refs/till/develop-green`.
//
// Setting (D172): TILL_GATE_CLOUD_RECEIPT = `accept` (default, the owner's decision) | `ignore` (always run the long
// suite locally). `off` and `0` read as `ignore`. Every cloud setting FAILS CLOSED (critic L1): a value it does not
// know reads as its strictest value (here `ignore`) and the hook prints a warning naming the setting and the value.
//
// Unit-tested in `test/scripts/cloud-receipt.test.mjs`.

export const RECEIPT_PREFIX = 'refs/till/green-tree/';
export const RECEIPT_HEADER = 'till gate receipt v1';
export const RECEIPT_VERSION = 1;
export const CLOUD_RECEIPT_SETTING = 'TILL_GATE_CLOUD_RECEIPT';
/** The zone the owner's machine runs in; the Studio suite assumes the machine zone is the book zone. */
export const CLOUD_TZ = 'Europe/Zurich';

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** @param {string} sha */
export function isSha(sha) {
  return typeof sha === 'string' && SHA.test(sha);
}

/**
 * The receipt ref of a tree. Throws on anything but a full git object id, so a ref can never be built from a
 * short or empty sha.
 * @param {string} tree
 */
export function receiptRef(tree) {
  if (!isSha(tree)) throw new Error(`not a full tree sha: ${JSON.stringify(tree)}`);
  return `${RECEIPT_PREFIX}${tree}`;
}

/**
 * One enumerated setting. Unset or empty: `fallback`. A known value or alias: that value. Anything else: `closed`, the
 * strictest value, with a warning (critic L1: a typo must never widen what is accepted).
 * @template {string} T
 * @param {Record<string, string | undefined>} env @param {string} name
 * @param {{ values: readonly T[], fallback: T, closed: T, aliases?: Record<string, T> }} spec
 * @returns {{ value: T, warning: string | null }}
 */
export function enumSetting(env, name, { values, fallback, closed, aliases = {} }) {
  const raw = (env[name] ?? '').trim().toLowerCase();
  if (raw === '') return { value: fallback, warning: null };
  const known = values.find((v) => v === raw) ?? aliases[raw];
  if (known) return { value: known, warning: null };
  return {
    value: closed,
    warning: `${name}=${JSON.stringify(env[name])} is not one of ${values.join(', ')}: read as ${closed}, the strict value`,
  };
}

/**
 * TILL_GATE_CLOUD_RECEIPT. Default `accept`; `ignore` (also `off`, `0`) means the long suite always runs locally; an
 * unknown value reads as `ignore` with a warning.
 * @param {Record<string, string | undefined>} env
 */
export function receiptModeSetting(env) {
  return enumSetting(env, CLOUD_RECEIPT_SETTING, {
    values: /** @type {const} */ (['accept', 'ignore']),
    fallback: 'accept',
    closed: 'ignore',
    aliases: { off: 'ignore', 0: 'ignore', on: 'accept', 1: 'accept' },
  });
}

export const PROMOTION_SETTING = 'TILL_GATE_CLOUD_RECEIPT_PROMOTION';

/**
 * TILL_GATE_CLOUD_RECEIPT_PROMOTION. Default `ignore`: a push to staging or main keeps today's blocking local full gate
 * whatever receipt exists; `accept` lets a receipt stand in there too. Unknown: `ignore`, with a warning.
 * @param {Record<string, string | undefined>} env
 */
export function promotionSetting(env) {
  return enumSetting(env, PROMOTION_SETTING, {
    values: /** @type {const} */ (['accept', 'ignore']),
    fallback: 'ignore',
    closed: 'ignore',
    aliases: { off: 'ignore', 0: 'ignore', on: 'accept', 1: 'accept' },
  });
}

export const PLATFORM_SETTING = 'TILL_GATE_CLOUD_RECEIPT_PLATFORM';

/**
 * TILL_GATE_CLOUD_RECEIPT_PLATFORM (critic M1). A cloud run is Linux; some suites only bite on macOS (the plugin
 * sandbox's seatbelt, F_FULLFSYNC durability, lsof-based checks) and skip or take another branch elsewhere.
 *  - `fill` (default): when the receipt's platform differs from this machine's, the platform-conditional suites
 *    (`platformSuites`) run here before the receipt is accepted;
 *  - `any`: accept the receipt as it is;
 *  - `same`: refuse a receipt from another platform.
 * Unknown: `same`, with a warning.
 * @param {Record<string, string | undefined>} env
 */
export function platformSetting(env) {
  return enumSetting(env, PLATFORM_SETTING, { values: /** @type {const} */ (['fill', 'any', 'same']), fallback: 'fill', closed: 'same' });
}

/**
 * A code line that makes a suite depend on the platform: `process.platform`, `os.platform()`/`platform()`, a quoted
 * `darwin`/`linux`/`win32`, `lsof`, `F_FULLFSYNC`, `sandbox-exec`. Derived by grep over test/ on 21.12.2026.
 */
export const PLATFORM_CONDITION = /process\.platform|\bos\.platform\(|\bplatform\(\)|['"`](darwin|linux|win32)['"`]|\blsof\b|F_FULLFSYNC|sandbox-exec/;

/**
 * The node test files whose code (comment lines skipped) holds a platform condition. The hook computes this from the
 * tree it gates, so a suite that gains a platform condition is filled from the next push on (fail closed);
 * `test/scripts/cloud-receipt.test.mjs` pins today's list so the change is seen.
 * @param {string[]} files @param {(file: string) => string} readSource
 */
export function platformSuites(files, readSource) {
  return files.filter((file) =>
    readSource(file)
      .split('\n')
      .some((line) => {
        const t = line.trimStart();
        return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) && PLATFORM_CONDITION.test(line);
      }),
  );
}

export const GREEN_SETTING = 'TILL_GATE_CLOUD_RECEIPT_GREEN';

/**
 * TILL_GATE_CLOUD_RECEIPT_GREEN (critic r2 L-a). `refs/till/develop-green` is what `~/.till/upgrade-nomadik.sh` trusts,
 * and a receipt's `host.platform` is only a claim (an unsigned tag, D308): a hand-made tag saying "darwin" would
 * otherwise mark develop green with nothing run on this machine.
 *  - `fill` (default): the background gate moves develop-green from a receipt ONLY after the platform-conditional
 *    suites ran green HERE, whatever platform the receipt claims, so develop-green always carries a local run;
 *  - `trust`: accept the receipt's platform claim (a same-platform receipt moves develop-green with no local run).
 * Unknown: `fill`, with a warning.
 * @param {Record<string, string | undefined>} env
 */
export function greenSetting(env) {
  return enumSetting(env, GREEN_SETTING, { values: /** @type {const} */ (['fill', 'trust']), fallback: 'fill', closed: 'fill' });
}

/**
 * What the background gate runs before a receipt moves develop-green: the platform fill is forced under `fill`.
 * @template {{ fillPlatform: boolean }} D
 * @param {D} decision an accepted `receiptDecision` @param {Record<string, string | undefined>} env
 * @returns {D}
 */
export function greenRun(decision, env) {
  return greenSetting(env).value === 'fill' ? { ...decision, fillPlatform: true } : decision;
}

export const TIMEOUT_SETTING = 'TILL_GATE_CLOUD_RECEIPT_TIMEOUT_MS';
export const RECEIPT_TIMEOUT_MS = 30_000;

/**
 * TILL_GATE_CLOUD_RECEIPT_TIMEOUT_MS (critic L3): how long the hook waits for origin when it looks a receipt up
 * (`git ls-remote`, then `git fetch`), each. Default 30 s. A lookup that runs out counts as "no receipt", so a slow or
 * unreachable origin can only make the hook run the long suite locally, never hang it. Not a positive integer: the
 * default, with a warning.
 * @param {Record<string, string | undefined>} env
 * @returns {{ value: number, warning: string | null }}
 */
export function receiptTimeoutMs(env) {
  const raw = (env[TIMEOUT_SETTING] ?? '').trim();
  if (raw === '') return { value: RECEIPT_TIMEOUT_MS, warning: null };
  if (/^[1-9]\d*$/.test(raw)) return { value: Number(raw), warning: null };
  return { value: RECEIPT_TIMEOUT_MS, warning: `${TIMEOUT_SETTING}=${JSON.stringify(raw)} is not a positive number of ms: read as ${RECEIPT_TIMEOUT_MS}` };
}

export const SIGNED_SETTING = 'TILL_GATE_CLOUD_RECEIPT_SIGNED';

/**
 * TILL_GATE_CLOUD_RECEIPT_SIGNED (critic M2), RESERVED. A receipt is an unsigned tag: it carries exactly the trust of a
 * push with `--no-verify`, so anyone who can push to the private repo can write one. Signed tags are a later
 * hardening. `off` (default) is today's behaviour; `on` is reserved and not implemented, so it accepts NO receipt
 * (fail closed) rather than accept an unsigned one. Unknown: `on`, with a warning.
 * @param {Record<string, string | undefined>} env
 */
export function signedSetting(env) {
  return enumSetting(env, SIGNED_SETTING, {
    values: /** @type {const} */ (['off', 'on']),
    fallback: 'off',
    closed: 'on',
    aliases: { 0: 'off', 1: 'on' },
  });
}

/**
 * The tagger of an annotated tag (`git cat-file tag` output): `Name <email>`, without the time, or null.
 * @param {string} text
 */
export function parseTagger(text) {
  const m = /^tagger (.+?<[^>]*>)/m.exec(text);
  return m ? m[1] : null;
}

/**
 * Who wrote a receipt, where and when, for the accept line and `gate:status` (critic M2: an unsigned receipt is shown
 * with its provenance, so a reader can judge it).
 * @param {ReturnType<typeof buildReceipt>} receipt @param {string | null} tagger the tagger of a tag receipt, the
 *   committer of a branch receipt @param {'tag' | 'branch'} [carrier]
 */
export function provenance(receipt, tagger, carrier = 'tag') {
  const host = receipt.host ?? {};
  const where = [host.platform, host.arch].filter(Boolean).join('/') || 'unknown platform';
  const cpus = typeof host.cpus === 'number' ? ` ${host.cpus} CPUs` : '';
  const user = typeof host.user === 'string' ? ` as ${host.user}` : '';
  const at = (/** @type {unknown} */ iso) => (typeof iso === 'string' ? iso.slice(0, 16).replace('T', ' ') : '?');
  const after = /** @type {any} */ (receipt).after;
  const second = after ? `; a SECOND RUN after the red tree ${String(after.tree).slice(0, 10)}, resting on the full run of ${String(after.fullTree).slice(0, 10)}: not for staging or main` : '';
  return `${carrier === 'branch' ? 'committed' : 'tagged'} by ${tagger ?? 'unknown'}, ran on ${where}${cpus}${user}, ${at(receipt.startedAt)} to ${at(receipt.finishedAt)} UTC${second}`;
}

/**
 * @param {Record<string, string | undefined>} env
 * @returns {'accept' | 'ignore'}
 */
export function receiptMode(env) {
  return receiptModeSetting(env).value;
}

/**
 * The three conditions of the cloud trial, checked before a cloud gate may write a receipt. Every fact is passed in
 * so the rules are testable without root, without gitleaks and in any zone.
 * @param {{ uid: number | null, env: Record<string, string | undefined>, gitleaks: string | null, zone?: string }} facts
 *   `uid`: the process user id (`process.getuid()`, null where there is none); `gitleaks`: its path on PATH or null;
 *   `zone`: the zone the process resolves (`Intl.DateTimeFormat().resolvedOptions().timeZone`)
 * @returns {{ ok: boolean, problems: string[] }}
 */
export function cloudConditions({ uid, env, gitleaks, zone }) {
  /** @type {string[]} */
  const problems = [];
  /** @type {Array<'user' | 'gitleaks' | 'tz'>} */
  const unmet = [];
  if (uid === 0) {
    unmet.push('user');
    problems.push(
      'running as root: two tests make a folder read-only, and root ignores the permission bits, so they cannot ' +
        'bite. Run as a user that owns the checkout, for example `runuser -u tillgate -- npm run gate:cloud` (gate:cloud does this by itself unless its user step is off).',
    );
  }
  if (!gitleaks) {
    unmet.push('gitleaks');
    problems.push(
      'gitleaks is not on PATH: the private-data suites need it. Install it, for example ' +
        '`GOBIN=/usr/local/bin go install github.com/zricethezav/gitleaks/v8@latest`.',
    );
  }
  const tz = (env.TZ ?? '').trim();
  if (tz !== CLOUD_TZ) {
    unmet.push('tz');
    problems.push(
      `TZ is ${tz ? JSON.stringify(tz) : 'not set'}${zone ? ` (the process resolves ${zone})` : ''}: the gate must run ` +
        `in ${CLOUD_TZ}, the zone of the owner's machine and of the book. Run with TZ=${CLOUD_TZ}.`,
    );
  }
  return { ok: problems.length === 0, problems, unmet };
}

// ---- Zero-config setup (owner, 21.12.2026: the owner configures nothing in the cloud environment). -------------
//
// `npm run gate:cloud` meets the three conditions itself inside the cloud container, each step a setting:
//   TILL_GATE_CLOUD_SETUP = auto (default: set up what is missing) | check (only check, refuse as before)
//   TILL_GATE_CLOUD_SETUP_TZ, TILL_GATE_CLOUD_SETUP_GITLEAKS, TILL_GATE_CLOUD_SETUP_USER = 1 (default) | 0 (that step
//   is not taken; its condition is then a refusal)
//   TILL_GATE_CLOUD_USER = the unprivileged user a root session runs the gate as (default `tillgate`)
//   TILL_GATE_CLOUD_GOBIN = where gitleaks is installed (default /usr/local/bin as root, else `$(go env GOPATH)/bin`)
//   TILL_GATE_CLOUD_GITLEAKS_MODULE = the module `go install` fetches (default `GITLEAKS_MODULE`, the trial's)

export const CLOUD_SETUP_SETTING = 'TILL_GATE_CLOUD_SETUP';
export const DEFAULT_GATE_USER = 'tillgate';
/** The module the trial installed through the Go module proxy in 25 s (the GitHub release download is blocked there). */
export const GITLEAKS_MODULE = 'github.com/zricethezav/gitleaks/v8@latest';

/** @param {string | undefined} value */
const on = (value) => (value ?? '1').trim() !== '0';

/**
 * The setup settings.
 * @param {Record<string, string | undefined>} env
 */
export function setupSettings(env) {
  const mode = enumSetting(env, CLOUD_SETUP_SETTING, { values: /** @type {const} */ (['auto', 'check']), fallback: 'auto', closed: 'check' });
  const user = (env.TILL_GATE_CLOUD_USER ?? '').trim();
  return {
    mode: mode.value,
    warning: mode.warning,
    tz: on(env.TILL_GATE_CLOUD_SETUP_TZ),
    gitleaks: on(env.TILL_GATE_CLOUD_SETUP_GITLEAKS),
    user: on(env.TILL_GATE_CLOUD_SETUP_USER),
    userName: /^[a-z_][a-z0-9_-]{0,31}$/.test(user) ? user : DEFAULT_GATE_USER,
    gobin: (env.TILL_GATE_CLOUD_GOBIN ?? '').trim(),
    module: (env.TILL_GATE_CLOUD_GITLEAKS_MODULE ?? '').trim() || GITLEAKS_MODULE,
  };
}

/**
 * Index entries `git status` does not report (critic L4): skip-worktree (`S`, `s`) and assume-unchanged (any lowercase
 * tag) in `git ls-files -v` output. A checkout with any of them may differ from its tree without looking dirty, so
 * gate:cloud refuses it.
 * @param {string} lsFilesV
 * @returns {string[]} the paths
 */
export function hiddenIndexEntries(lsFilesV) {
  /** @type {string[]} */
  const out = [];
  for (const line of lsFilesV.split('\n')) {
    const m = /^(\S) (.+)$/.exec(line);
    if (m && (m[1] === 'S' || /[a-z]/.test(m[1]))) out.push(m[2]);
  }
  return out;
}

/**
 * Critic L5: gate:cloud is for a cloud container. On macOS (the owner's Mac, where the long suite is the very load the
 * receipt saves) it refuses unless TILL_GATE_CLOUD_LOCAL=1, and then it runs under the shared gate lock, like every
 * full gate on that machine, so it queues behind a running gate instead of slowing it into timeouts.
 * @param {{ platform: string, env: Record<string, string | undefined> }} facts
 * @returns {{ allow: boolean, lock: boolean, reason: string }}
 */
export function localRun({ platform, env }) {
  if (platform !== 'darwin') return { allow: true, lock: false, reason: '' };
  if ((env.TILL_GATE_CLOUD_LOCAL ?? '').trim() !== '1') {
    return {
      allow: false,
      lock: false,
      reason: 'this is macOS, not a cloud container: the receipt exists so the long suite does not run here. Set TILL_GATE_CLOUD_LOCAL=1 to run it anyway (under the shared gate lock).',
    };
  }
  return { allow: true, lock: (env.TILL_GATE_CLOUD_LOCKED ?? '') !== '1', reason: '' };
}

export const CHECKOUT_SETTING = 'TILL_GATE_CLOUD_CHECKOUT';

/**
 * TILL_GATE_CLOUD_CHECKOUT (critic H1, M3): where gate:cloud runs the gate. Never in the session's own checkout (its
 * node_modules or dist could be stale and certify a tree they were not built from): always in a FRESH checkout of the
 * commit, in a directory created for the run (and owned by the gate user), with `npm ci` in root, `app/` and `web/`.
 *  - `auto` (default): a `git worktree add --detach`, the way the background gate does; when the gate user cannot read
 *    the shared git dir (a checkout under /root), a full local clone instead;
 *  - `worktree`: always a worktree (refuse when the gate user cannot read it);
 *  - `clone`: always a full local clone with its own .git (nothing shared with the session's checkout).
 * Unknown: `clone`, the most isolated, with a warning.
 * @param {Record<string, string | undefined>} env
 */
export function checkoutSetting(env) {
  return enumSetting(env, CHECKOUT_SETTING, { values: /** @type {const} */ (['auto', 'worktree', 'clone']), fallback: 'auto', closed: 'clone' });
}

/**
 * What gate:cloud does about each unmet condition: the steps it takes, and what it must refuse.
 * @param {{ uid: number | null, env: Record<string, string | undefined>, gitleaks: string | null, zone?: string,
 *   go: string | null, gopath?: string | null }} facts
 *   `go`: the go binary on PATH, or null; `gopath`: `go env GOPATH`
 * @returns {{ steps: Array<{ step: 'tz' } | { step: 'gitleaks', gobin: string, module: string } | { step: 'user', name: string }>,
 *   problems: string[] }}
 */
export function planSetup(facts) {
  const settings = setupSettings(facts.env);
  const conditions = cloudConditions(facts);
  /** @type {ReturnType<typeof planSetup>['steps']} */
  const steps = [];
  /** @type {string[]} */
  const problems = [];
  conditions.unmet.forEach((kind, i) => {
    const problem = conditions.problems[i];
    const off = (/** @type {string} */ name) => `${problem} (${name})`;
    if (settings.mode === 'check') return void problems.push(off(settings.warning ?? `${CLOUD_SETUP_SETTING}=check`));
    if (kind === 'tz') {
      if (settings.tz) steps.push({ step: 'tz' });
      else problems.push(off('TILL_GATE_CLOUD_SETUP_TZ=0'));
    } else if (kind === 'gitleaks') {
      if (!settings.gitleaks) return void problems.push(off('TILL_GATE_CLOUD_SETUP_GITLEAKS=0'));
      if (!facts.go) return void problems.push(off('and there is no `go` on PATH to install it with'));
      const gobin = settings.gobin || (facts.uid === 0 ? '/usr/local/bin' : facts.gopath ? `${facts.gopath}/bin` : '');
      if (!gobin) return void problems.push(off('and `go env GOPATH` gave no folder to install it into; set TILL_GATE_CLOUD_GOBIN'));
      steps.push({ step: 'gitleaks', gobin, module: settings.module });
    } else if (settings.user) {
      steps.push({ step: 'user', name: settings.userName });
    } else {
      problems.push(off('TILL_GATE_CLOUD_SETUP_USER=0'));
    }
  });
  return { steps, problems };
}

/**
 * The variables the gate's children get from the setup steps: TZ, and the gitleaks folder in front of PATH.
 * @param {Record<string, string | undefined>} env @param {ReturnType<typeof planSetup>['steps']} steps
 * @param {string} delimiter the PATH separator
 * @returns {Record<string, string>}
 */
export function setupEnv(env, steps, delimiter = ':') {
  /** @type {Record<string, string>} */
  const out = {};
  for (const step of steps) {
    if (step.step === 'tz') out.TZ = CLOUD_TZ;
    if (step.step === 'gitleaks') {
      const path = env.PATH ?? '';
      const parts = path.split(delimiter);
      out.PATH = parts.includes(step.gobin) ? path : [step.gobin, path].filter(Boolean).join(delimiter);
    }
  }
  return out;
}

/**
 * How a root session runs a command as the gate user: `runuser` where there is one, else `su`. The environment goes
 * explicitly through `env K=V ...`, because both reset parts of it (HOME, and PATH on some systems).
 * @param {{ user: string, home: string, vars: Record<string, string>, cmd: string[], runuser: boolean }} input
 * @returns {{ file: string, args: string[] }}
 */
export function asUserCommand({ user, home, vars, cmd, runuser }) {
  const assignments = Object.entries({ ...vars, HOME: home, USER: user, LOGNAME: user }).map(([k, v]) => `${k}=${v}`);
  if (runuser) return { file: 'runuser', args: ['-u', user, '--', 'env', ...assignments, ...cmd] };
  const quote = (/** @type {string} */ word) => `'${word.replace(/'/g, `'\\''`)}'`;
  return { file: 'su', args: ['-s', '/bin/sh', user, '-c', ['env', ...assignments, ...cmd].map(quote).join(' ')] };
}

/**
 * The test concurrency of a cloud gate: the caller's TILL_TEST_CONCURRENCY when set, else the core count (the trial:
 * 4 workers on 4 cores were 22 percent faster than the runner's load-based 3, with the same results).
 * @param {Record<string, string | undefined>} env @param {number} cores
 */
export function cloudConcurrency(env, cores) {
  const set = (env.TILL_TEST_CONCURRENCY ?? '').trim();
  if (/^[1-9]\d*$/.test(set)) return set;
  return String(Math.max(1, Math.floor(cores) || 1));
}

/**
 * The pass counts a gate log prints: every node TAP summary block (`# tests N` ... `# todo N`; the preflight, the main
 * run and any load retry each print one) and the Studio vitest summary (`Tests  1 failed | 7137 passed | 2 expected
 * fail (7140)`). Counts as printed; a retried file counts in its own block.
 * @param {string} log
 */
export function parseCounts(log) {
  const lines = log.replace(/\u001b\[[0-9;]*m/g, '').split('\n');
  /** @type {Array<Record<string, number>>} */
  const node = [];
  /** @type {Record<string, number> | null} */
  let block = null;
  for (const line of lines) {
    const m = /^# (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)\s*$/.exec(line);
    if (!m) continue;
    if (m[1] === 'tests' || block === null || m[1] in block) {
      block = {};
      node.push(block);
    }
    block[m[1]] = Number(m[2]);
  }
  /** @type {Record<string, number>} */
  const nodeTotal = {};
  for (const b of node) for (const [k, v] of Object.entries(b)) nodeTotal[k] = (nodeTotal[k] ?? 0) + v;
  /** @type {Record<string, number> | null} */
  let studio = null;
  for (const line of lines) {
    const m = /^\s*Tests\s+(.*)\((\d+)\)\s*$/.exec(line);
    if (!m) continue;
    /** @type {Record<string, number>} */
    const s = { tests: Number(m[2]) };
    for (const part of m[1].split('|')) {
      const p = /(\d+)\s+([a-z ]+?)\s*$/.exec(part.trim());
      if (p) s[p[2].replace(/ /g, '_')] = Number(p[1]);
    }
    studio = s;
  }
  return { node: nodeTotal, nodeRuns: node.length, studio };
}

/**
 * Critic L6, a backstop behind the exit code: no receipt when the log does not show a passing run. It refuses when no
 * node test summary was printed, when the node summaries count failed or cancelled tests that no load retry cleared
 * (every `LOAD RETRY: ... still failing` line must say `0 still failing`, and there must be one), when there is no
 * Studio vitest summary, or when the last one counts failed tests. Setting: TILL_GATE_CLOUD_BACKSTOP (default 1; 0
 * trusts the exit code alone).
 * @param {ReturnType<typeof parseCounts>} counts @param {string} log
 * @returns {string[]} the problems (empty = the log agrees with the exit code)
 */
export function countsBackstop(counts, log) {
  /** @type {string[]} */
  const problems = [];
  if (counts.nodeRuns === 0) problems.push('the log holds no node test summary (no node run finished)');
  const bad = (counts.node.fail ?? 0) + (counts.node.cancelled ?? 0);
  if (bad > 0) {
    const retries = [...log.matchAll(/LOAD RETRY: \d+ of \d+ file\(s\) passed alone, (\d+) still failing/g)].map((m) => Number(m[1]));
    if (retries.length === 0 || retries.some((n) => n > 0)) {
      problems.push(`the node summaries count ${bad} failed or cancelled test(s) and no load retry cleared them`);
    }
  }
  if (!counts.studio) problems.push('the log holds no Studio vitest summary');
  else if ((counts.studio.failed ?? 0) > 0) problems.push(`the last Studio summary counts ${counts.studio.failed} failed test(s)`);
  return problems;
}

/**
 * The receipt body, one JSON object.
 * @param {{ commit: string, tree: string, kinds: string[], node: string, host: Record<string, unknown>,
 *   settings: Record<string, string>, startedAt: string, finishedAt: string, durationSec: number,
 *   counts: ReturnType<typeof parseCounts>, after?: Record<string, unknown> }} facts
 *   `after`: a second run after a red one (D322, `./red-run.mjs`): the red run, the full run it rests on, the diff
 */
export function buildReceipt(facts) {
  if (!isSha(facts.commit) || !isSha(facts.tree)) throw new Error('a receipt needs the full commit and tree sha');
  return {
    version: RECEIPT_VERSION,
    tree: facts.tree,
    commit: facts.commit,
    exitCode: 0,
    kinds: [...facts.kinds],
    node: facts.node,
    host: facts.host,
    settings: facts.settings,
    startedAt: facts.startedAt,
    finishedAt: facts.finishedAt,
    durationSec: facts.durationSec,
    counts: facts.counts,
    ...(facts.after ? { after: facts.after } : {}),
  };
}

/** @param {ReturnType<typeof buildReceipt>} receipt */
export function receiptMessage(receipt) {
  return `${RECEIPT_HEADER}\n\n${JSON.stringify(receipt, null, 2)}\n`;
}

/**
 * The input of `git mktag` for a receipt: an annotated tag object on the tested commit, named after the ref.
 * @param {{ commit: string, ident: string, receipt: ReturnType<typeof buildReceipt> }} input
 *   `ident`: `Name <email> <epoch> <tz>`, as `git var GIT_COMMITTER_IDENT` prints it
 */
export function receiptTagText({ commit, ident, receipt }) {
  if (!isSha(commit)) throw new Error('a receipt tag needs the full commit sha');
  const name = receiptRef(receipt.tree).slice('refs/till/'.length);
  return `object ${commit}\ntype commit\ntag ${name}\ntagger ${ident}\n\n${receiptMessage(receipt)}`;
}

/**
 * Reads a receipt back from an annotated tag (`git cat-file tag <ref>`, headers included) or from its message alone.
 * Null when it is not a receipt this version understands.
 * @param {string} text
 * @returns {ReturnType<typeof buildReceipt> | null}
 */
export function parseReceipt(text) {
  const at = text.indexOf(RECEIPT_HEADER);
  if (at < 0) return null;
  const body = text.slice(at + RECEIPT_HEADER.length);
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  try {
    const receipt = JSON.parse(body.slice(start, end + 1));
    if (receipt?.version !== RECEIPT_VERSION || !isSha(receipt.tree) || !isSha(receipt.commit)) return null;
    if (!Array.isArray(receipt.kinds)) return null;
    return receipt;
  } catch {
    return null;
  }
}

/** @param {number} secs */
export function formatDuration(secs) {
  if (!Number.isFinite(secs) || secs < 0) return '? min';
  const min = Math.round(secs / 60);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

/**
 * Whether a receipt stands in for the local long suite.
 * @param {{ env: Record<string, string | undefined>, pushedTree: string,
 *   receipt: ReturnType<typeof parseReceipt>, taggedTree: string | null, promotion?: boolean, tagger?: string | null }} input
 *   `tagger`: the receipt tag's tagger (`parseTagger`), shown in the accept line; `localPlatform`: `process.platform`
 *   here, compared with the receipt's `host.platform` (TILL_GATE_CLOUD_RECEIPT_PLATFORM)
 *   `promotion`: the push goes to staging or main (then TILL_GATE_CLOUD_RECEIPT_PROMOTION decides)
 *   `receipt`: the parsed receipt fetched from origin, or null when there is none; `taggedTree`: the tree of the
 *   commit the receipt's tag points at, read locally after the fetch (null when it could not be read); for a receipt
 *   branch, the tree of the branch's commit
 *   `carrier`: `tag` (default) or `branch`; `branchProblem`: `branchReceiptProblem` for a branch (null when it holds)
 * @returns {{ accept: boolean, runWeb: boolean, fillPlatform: boolean, text: string, line: string, reason: string, warnings: string[] }}
 *   `fillPlatform`: the receipt ran on another platform, so the platform-conditional suites run here first
 *   `runWeb`: the receipt does not cover the website build, so it still runs locally; `text`: what happened, `line`:
 *   the same as the hook prints it; `reason`: why a receipt was not used (empty when it was)
 */
export function receiptDecision({ env, pushedTree, receipt, taggedTree, promotion = false, tagger = null, localPlatform = 'unknown', carrier = 'tag', branchProblem = null }) {
  const short = pushedTree.slice(0, 10);
  const setting = receiptModeSetting(env);
  /** @type {string[]} */
  const promote = promotionSetting(env);
  const signed = signedSetting(env);
  const platform = platformSetting(env);
  const branch = branchSetting(env, promotion);
  const warnings = [setting.warning, promotion ? promote.warning : null, signed.warning, receiptTimeoutMs(env).warning, platform.warning, carrier === 'branch' ? branch.warning : null].filter(
    (w) => w !== null,
  );
  const no = (/** @type {string} */ why) => {
    const text = `no cloud receipt used for tree ${short}: ${why}`;
    return { accept: false, runWeb: true, fillPlatform: false, text, line: `pre-push: ${text}`, reason: why, warnings };
  };
  if (setting.value === 'ignore') return no(`${CLOUD_RECEIPT_SETTING}=ignore, the long suite runs locally`);
  if (signed.value === 'on') return no(`${SIGNED_SETTING}=on is reserved: signed receipts are not implemented yet, so no receipt is accepted`);
  if (promotion && promote.value === 'ignore') return no(`a promotion to staging or main keeps its local full gate (${PROMOTION_SETTING}=ignore)`);
  if (!receipt) return no('none on origin');
  if (receipt.tree !== pushedTree) return no(`the receipt names tree ${String(receipt.tree).slice(0, 10)}`);
  if (carrier === 'branch' && branch.value === 'ignore') return no(`a receipt branch, and ${BRANCH_SETTING}=ignore takes tags only`);
  if (taggedTree !== pushedTree) return no('the commit the receipt points at does not carry this tree');
  if (carrier === 'branch' && branchProblem) return no(branchProblem);
  if (receipt.exitCode !== 0) return no('the receipt does not record a passing gate');
  if (!receipt.kinds.includes('gate')) return no('the receipt does not cover the full gate');
  // D322: a second run after a red one tests what failed and what the fix reaches. Enough for develop, never for a promotion.
  const after = /** @type {any} */ (receipt).after;
  if (promotion && after) return no('the receipt is a second run after a red one, not a full gate');
  const ranOn = typeof receipt.host?.platform === 'string' ? receipt.host.platform : 'unknown';
  const crossPlatform = ranOn === 'unknown' || ranOn !== localPlatform;
  if (crossPlatform && platform.value === 'same') return no(`it ran on ${ranOn}, this machine is ${localPlatform} (${PLATFORM_SETTING}=same)`);
  const fillPlatform = crossPlatform && platform.value === 'fill';
  const when = typeof receipt.finishedAt === 'string' ? receipt.finishedAt.slice(0, 16).replace('T', ' ') : '?';
  const text = `cloud receipt for tree ${short} (${when} UTC, ${formatDuration(receipt.durationSec)}) accepted: ${provenance(receipt, tagger, carrier)}`;
  const filled =
    (carrier === 'branch' ? `; carried by the branch ${receiptBranchRef(pushedTree).slice('refs/heads/'.length)}` : '') +
    (fillPlatform ? `; it ran on ${ranOn}, so the ${localPlatform} platform suites run here first` : '');
  return { accept: true, runWeb: !receipt.kinds.includes('web'), fillPlatform, text: `${text}${filled}`, line: `pre-push: ${text}${filled}`, reason: '', warnings };
}

// ---- The receipt branch (D308 follow-up, 22.12.2026): a carrier a cloud session may push. -------------------------
//
// WHY. The cloud run of 22.12.2026 was green, but the session's git proxy refused the push of
// `refs/till/green-tree/<tree>` (HTTP 403): a cloud session may push `claude/*` branches and nothing else. So the same
// receipt may also travel as a BRANCH, `claude/green-tree/<tree>`: one commit whose tree is the tested tree, whose one
// parent is the tested commit, and whose message is the receipt (`receiptMessage`). The hook reads it with the same
// checks as the tag (the receipt's tree = the tree of its commit = the pushed tree, a passing gate, the kinds), plus
// two the branch needs: exactly one parent, and that parent is the commit the receipt names and carries the same tree.
// TRUST. A branch receipt is WEAKER than a tag receipt: every cloud session may push a `claude/*` branch, also one
// that may not push a tag, so any agent session could forge one. For develop the owner accepts that (D322, 22.12.2026,
// "cloud test counts"): what a forged one could reach is a commit already on develop, and develop-green still needs the
// platform suites on this machine. For staging and main a branch counts only with an explicit `accept`.
//
// Settings (D172), each failing closed:
//  - TILL_GATE_CLOUD_RECEIPT_CARRIER (gate:cloud): `auto` (default: the tag, and when origin refuses the tag, the
//    branch, by itself) | `tag` (the tag only, D308 as first built) | `branch` (the branch only). Unknown: `tag`.
//  - TILL_GATE_CLOUD_RECEIPT_BRANCH (the hook and gate:status): `accept` (default for develop, D322: a receipt branch may
//    stand in for the long suite) | `ignore` (default for staging and main: only tags count). Unknown: `ignore`.
//  - TILL_GATE_CLOUD_RECEIPT_KEEP_DAYS (gate:cloud, after a pushed receipt): receipts on origin older than this many
//    days are deleted, except those of the trees develop, staging and main point at and the one just written.
//    Default 14; `0` never deletes. Not a whole number: the default, with a warning.

export const RECEIPT_BRANCH_PREFIX = 'refs/heads/claude/green-tree/';
/** Where the hook keeps its local copy of a fetched receipt branch (never under refs/heads, never pushed). */
export const RECEIPT_BRANCH_LOCAL_PREFIX = 'refs/till/green-branch/';
export const CARRIER_SETTING = 'TILL_GATE_CLOUD_RECEIPT_CARRIER';
export const BRANCH_SETTING = 'TILL_GATE_CLOUD_RECEIPT_BRANCH';
export const KEEP_DAYS_SETTING = 'TILL_GATE_CLOUD_RECEIPT_KEEP_DAYS';
export const RECEIPT_KEEP_DAYS = 14;

/**
 * The receipt branch of a tree, on origin. Throws on anything but a full git object id.
 * @param {string} tree
 */
export function receiptBranchRef(tree) {
  if (!isSha(tree)) throw new Error(`not a full tree sha: ${JSON.stringify(tree)}`);
  return `${RECEIPT_BRANCH_PREFIX}${tree}`;
}

/** @param {string} tree */
export function receiptBranchLocalRef(tree) {
  if (!isSha(tree)) throw new Error(`not a full tree sha: ${JSON.stringify(tree)}`);
  return `${RECEIPT_BRANCH_LOCAL_PREFIX}${tree}`;
}

/**
 * TILL_GATE_CLOUD_RECEIPT_CARRIER, read by gate:cloud.
 * @param {Record<string, string | undefined>} env
 */
export function carrierSetting(env) {
  return enumSetting(env, CARRIER_SETTING, { values: /** @type {const} */ (['auto', 'tag', 'branch']), fallback: 'auto', closed: 'tag' });
}

/**
 * TILL_GATE_CLOUD_RECEIPT_BRANCH, read by the hook and gate:status. Default `accept` for develop (D322, owner), `ignore`
 * for a promotion to staging or main, where only an explicit `accept` lets a branch count.
 * @param {Record<string, string | undefined>} env @param {boolean} [promotion]
 */
export function branchSetting(env, promotion = false) {
  return enumSetting(env, BRANCH_SETTING, {
    values: /** @type {const} */ (['accept', 'ignore']),
    fallback: promotion ? 'ignore' : 'accept',
    closed: 'ignore',
    aliases: { off: 'ignore', 0: 'ignore', on: 'accept', 1: 'accept' },
  });
}

/**
 * TILL_GATE_CLOUD_RECEIPT_KEEP_DAYS. `0` keeps every receipt. A value that is not a whole number reads as `0`, with a
 * warning: for a delete, keeping everything is the strict reading.
 * @param {Record<string, string | undefined>} env
 * @returns {{ value: number, warning: string | null }}
 */
export function keepDaysSetting(env) {
  const raw = (env[KEEP_DAYS_SETTING] ?? '').trim();
  if (raw === '') return { value: RECEIPT_KEEP_DAYS, warning: null };
  if (/^\d+$/.test(raw)) return { value: Number(raw), warning: null };
  return { value: 0, warning: `${KEEP_DAYS_SETTING}=${JSON.stringify(raw)} is not a whole number of days: read as 0, every receipt is kept` };
}

/**
 * The input of `git commit-tree` for a receipt branch: the tested tree, the tested commit as the one parent, the
 * receipt as the message. Returned as the arguments and the message, so the caller runs git.
 * @param {ReturnType<typeof buildReceipt>} receipt
 * @returns {{ args: string[], message: string }}
 */
export function receiptCommitArgs(receipt) {
  if (!isSha(receipt.tree) || !isSha(receipt.commit)) throw new Error('a receipt commit needs the full commit and tree sha');
  return { args: ['commit-tree', receipt.tree, '-p', receipt.commit, '-F', '-'], message: receiptMessage(receipt) };
}

/**
 * The header facts of a raw commit (`git cat-file commit` output): its tree, its parents and its committer.
 * @param {string} text
 * @returns {{ tree: string | null, parents: string[], committer: string | null, at: number | null }}
 */
export function parseCommitObject(text) {
  const head = text.split('\n\n')[0] ?? '';
  const tree = /^tree ([0-9a-f]{40,64})$/m.exec(head)?.[1] ?? null;
  const parents = [...head.matchAll(/^parent ([0-9a-f]{40,64})$/gm)].map((m) => m[1]);
  const who = /^committer (.+?<[^>]*>) (\d+) [+-]\d{4}$/m.exec(head);
  return { tree, parents, committer: who ? who[1] : null, at: who ? Number(who[2]) : null };
}

/**
 * The epoch seconds of an annotated tag's tagger line, or null.
 * @param {string} text
 */
export function tagTime(text) {
  const m = /^tagger .+?<[^>]*> (\d+) [+-]\d{4}$/m.exec(text);
  return m ? Number(m[1]) : null;
}

/**
 * The receipts `git ls-remote origin <both prefixes>` lists: one per line, `<sha>\t<ref>`. A peeled line (`^{}`) and
 * anything that is not a receipt ref of a full tree sha is skipped.
 * @param {string} text
 * @returns {Array<{ sha: string, ref: string, carrier: 'tag' | 'branch', tree: string }>}
 */
export function parseReceiptListing(text) {
  /** @type {ReturnType<typeof parseReceiptListing>} */
  const out = [];
  for (const line of text.split('\n')) {
    const [sha = '', ref = ''] = line.trim().split(/\s+/);
    if (!isSha(sha) || ref.endsWith('^{}')) continue;
    const carrier = ref.startsWith(RECEIPT_PREFIX) ? 'tag' : ref.startsWith(RECEIPT_BRANCH_PREFIX) ? 'branch' : null;
    if (carrier === null) continue;
    const tree = ref.slice((carrier === 'tag' ? RECEIPT_PREFIX : RECEIPT_BRANCH_PREFIX).length);
    if (isSha(tree)) out.push({ sha, ref, carrier, tree });
  }
  return out;
}

/**
 * Which receipts on origin to delete: those older than `keepDays`, except a receipt of a tree in `keepTrees` (the
 * trees develop, staging and main point at, and the one just written). A receipt whose age could not be read is kept.
 * `keepDays` 0 deletes nothing.
 * @param {{ receipts: Array<{ ref: string, tree: string, at: number | null }>, nowSec: number, keepDays: number,
 *   keepTrees: Iterable<string> }} input
 * @returns {{ remove: string[], keep: string[] }}
 */
export function planPrune({ receipts, nowSec, keepDays, keepTrees }) {
  const protectedTrees = new Set(keepTrees);
  /** @type {string[]} */
  const remove = [];
  /** @type {string[]} */
  const keep = [];
  for (const r of receipts) {
    const old = keepDays > 0 && r.at !== null && nowSec - r.at > keepDays * 86_400;
    (old && !protectedTrees.has(r.tree) ? remove : keep).push(r.ref);
  }
  return { remove, keep };
}

/**
 * The two checks a receipt BRANCH needs beyond the tag's (`receiptDecision` checks the rest): exactly one parent, and
 * that parent is the commit the receipt names and carries the pushed tree. Null when they hold, else why not.
 * @param {{ receipt: ReturnType<typeof parseReceipt>, parents: string[], parentTree: string | null, pushedTree: string }} input
 * @returns {string | null}
 */
export function branchReceiptProblem({ receipt, parents, parentTree, pushedTree }) {
  if (!receipt) return null;
  if (parents.length !== 1) return `the receipt branch commit has ${parents.length} parents, not the tested commit alone`;
  if (parents[0] !== receipt.commit) return `the receipt branch commit's parent is not the tested commit ${String(receipt.commit).slice(0, 10)}`;
  if (parentTree !== pushedTree) return 'the tested commit the receipt branch rests on does not carry this tree';
  return null;
}

/**
 * The Studio preflight in a cloud gate (22.12.2026): gate:cloud passes TILL_GATE_PREFLIGHT_STUDIO_RELATED to the gate,
 * `0` unless the caller set it (then the caller's value). The receipt records the value, so a reader sees it.
 * @param {Record<string, string | undefined>} env
 * @returns {{ TILL_GATE_PREFLIGHT_STUDIO_RELATED: string }}
 */
export function cloudPreflightEnv(env) {
  const set = (env.TILL_GATE_PREFLIGHT_STUDIO_RELATED ?? '').trim();
  return { TILL_GATE_PREFLIGHT_STUDIO_RELATED: set === '' ? '0' : set };
}
