// Unit tests for scripts/lib/cloud-receipt.mjs, the cloud gate receipts (D308): the receipt key, the three conditions
// of the cloud trial and the zero-config setup that meets them (all facts injected, so no root, no gitleaks and no go
// are needed), the receipt format, and the hook's accept/ignore decision. Plus a ratchet on the two scripts that use
// them. One test runs `git mktag` in a temp repo to prove git accepts the tag text and that `git cat-file tag` reads
// back as a receipt. Offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanGitEnv } from '../lib/git-env.mjs';
import {
  CLOUD_RECEIPT_SETTING,
  CLOUD_TZ,
  DEFAULT_GATE_USER,
  GITLEAKS_MODULE,
  RECEIPT_HEADER,
  asUserCommand,
  buildReceipt,
  cloudConcurrency,
  cloudConditions,
  formatDuration,
  parseCounts,
  parseReceipt,
  planSetup,
  receiptDecision,
  receiptMessage,
  receiptMode,
  receiptModeSetting,
  promotionSetting,
  signedSetting,
  receiptTimeoutMs,
  platformSetting,
  platformSuites,
  PLATFORM_CONDITION,
  checkoutSetting,
  hiddenIndexEntries,
  greenRun,
  greenSetting,
  localRun,
  countsBackstop,
  parseTagger,
  provenance,
  enumSetting,
  receiptRef,
  receiptTagText,
  setupEnv,
  setupSettings,
} from '../../scripts/lib/cloud-receipt.mjs';

const TREE = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const COMMIT = 'c'.repeat(40);

/** @param {Partial<Parameters<typeof buildReceipt>[0]>} [over] */
function receipt(over = {}) {
  return buildReceipt({
    commit: COMMIT,
    tree: TREE,
    kinds: ['gate', 'web'],
    node: 'v22.23.5',
    host: { platform: 'linux', cpus: 4 },
    settings: { TZ: CLOUD_TZ, TILL_TEST_CONCURRENCY: '4' },
    startedAt: '2026-12-21T20:00:00.000Z',
    finishedAt: '2026-12-21T20:55:12.000Z',
    durationSec: 3312,
    counts: { node: { tests: 10, pass: 10 }, nodeRuns: 1, studio: null },
    ...over,
  });
}

// ---- the key ---------------------------------------------------------------------------------------

test('the receipt is keyed by the tree, under refs/till/green-tree/', () => {
  assert.equal(receiptRef(TREE), `refs/till/green-tree/${TREE}`);
  assert.equal(receiptRef('d'.repeat(64)), `refs/till/green-tree/${'d'.repeat(64)}`, 'a SHA-256 repository works too');
});

test('a receipt ref is never built from a short, empty or foreign id', () => {
  for (const bad of ['', 'abc1234', TREE.toUpperCase(), `${TREE}\n`, '../../heads/develop', 'g'.repeat(40)]) {
    assert.throws(() => receiptRef(bad), /not a full tree sha/, JSON.stringify(bad));
  }
});

// ---- the receipt setting ----------------------------------------------------------------------------

test('TILL_GATE_CLOUD_RECEIPT defaults to accept (the owner decision); ignore, off and 0 run the long suite locally', () => {
  assert.equal(CLOUD_RECEIPT_SETTING, 'TILL_GATE_CLOUD_RECEIPT');
  assert.equal(receiptMode({}), 'accept');
  assert.equal(receiptMode({ TILL_GATE_CLOUD_RECEIPT: '' }), 'accept');
  assert.equal(receiptMode({ TILL_GATE_CLOUD_RECEIPT: 'accept' }), 'accept');
  for (const value of ['ignore', 'IGNORE', ' ignore ', 'off', '0']) {
    assert.equal(receiptMode({ TILL_GATE_CLOUD_RECEIPT: value }), 'ignore', value);
  }
});

test('an unknown TILL_GATE_CLOUD_RECEIPT fails closed to ignore, with a warning the hook prints (critic L1)', () => {
  assert.deepEqual(receiptModeSetting({}), { value: 'accept', warning: null });
  const typo = receiptModeSetting({ TILL_GATE_CLOUD_RECEIPT: 'acept' });
  assert.equal(typo.value, 'ignore');
  assert.match(String(typo.warning), /TILL_GATE_CLOUD_RECEIPT="acept" is not one of accept, ignore: read as ignore/);
  const d = receiptDecision({ env: { TILL_GATE_CLOUD_RECEIPT: 'yes please' }, pushedTree: TREE, receipt: receipt(), taggedTree: TREE });
  assert.equal(d.accept, false);
  assert.equal(d.warnings.length, 1);
  assert.deepEqual(enumSetting({ X: 'b' }, 'X', { values: ['a', 'b'], fallback: 'a', closed: 'a' }), { value: 'b', warning: null });
});

// ---- the conditions --------------------------------------------------------------------------------

const GOOD = { uid: 1000, env: { TZ: CLOUD_TZ }, gitleaks: '/usr/local/bin/gitleaks', zone: CLOUD_TZ };

test('the three conditions of the trial pass for a non-root user with gitleaks in Europe/Zurich', () => {
  assert.deepEqual(cloudConditions(GOOD), { ok: true, problems: [], unmet: [] });
  assert.equal(cloudConditions({ ...GOOD, uid: null }).ok, true, 'a platform without user ids is not root');
});

test('root, a missing gitleaks and a wrong TZ are each named, with the way out', () => {
  const root = cloudConditions({ ...GOOD, uid: 0 });
  assert.deepEqual(root.unmet, ['user']);
  assert.match(root.problems[0], /root ignores the permission bits/);
  const leaks = cloudConditions({ ...GOOD, gitleaks: null });
  assert.deepEqual(leaks.unmet, ['gitleaks']);
  assert.match(leaks.problems[0], /go install github\.com\/zricethezav\/gitleaks/);
  for (const env of [{}, { TZ: '' }, { TZ: 'UTC' }, { TZ: 'Europe/Berlin' }]) {
    const r = cloudConditions({ ...GOOD, env });
    assert.deepEqual(r.unmet, ['tz'], JSON.stringify(env));
    assert.match(r.problems[0], /TZ=Europe\/Zurich/);
  }
  // The system zone alone is not enough: the gate's children get TZ explicitly, as the trial ran them.
  assert.deepEqual(cloudConditions({ ...GOOD, env: {}, zone: CLOUD_TZ }).unmet, ['tz']);
  assert.equal(cloudConditions({ ...GOOD, env: { TZ: ' Europe/Zurich ' } }).ok, true, 'surrounding blanks are not a different zone');
});

test('every unmet condition is reported at once, not one per attempt', () => {
  const r = cloudConditions({ uid: 0, env: {}, gitleaks: null, zone: 'UTC' });
  assert.deepEqual(r.unmet, ['user', 'gitleaks', 'tz']);
  assert.match(r.problems[2], /the process resolves UTC/);
});

// ---- zero-config setup --------------------------------------------------------------------------------

const BARE = { uid: 0, env: {}, gitleaks: null, zone: 'UTC', go: '/usr/local/go/bin/go', gopath: '/root/go' };

test('the setup defaults to auto with every step on, the user tillgate and the trial gitleaks module', () => {
  assert.deepEqual(setupSettings({}), {
    mode: 'auto', warning: null, tz: true, gitleaks: true, user: true, userName: DEFAULT_GATE_USER, gobin: '', module: GITLEAKS_MODULE,
  });
  assert.equal(DEFAULT_GATE_USER, 'tillgate');
  assert.equal(GITLEAKS_MODULE, 'github.com/zricethezav/gitleaks/v8@latest');
  assert.equal(setupSettings({ TILL_GATE_CLOUD_SETUP: 'CHECK' }).mode, 'check');
  const typo = setupSettings({ TILL_GATE_CLOUD_SETUP: 'atuo' });
  assert.equal(typo.mode, 'check', 'an unknown value fails closed: only check');
  assert.match(String(typo.warning), /TILL_GATE_CLOUD_SETUP="atuo" is not one of auto, check: read as check/);
  assert.equal(setupSettings({ TILL_GATE_CLOUD_USER: 'ci-gate' }).userName, 'ci-gate');
  assert.equal(setupSettings({ TILL_GATE_CLOUD_USER: 'root; rm -rf /' }).userName, DEFAULT_GATE_USER, 'not a user name: the default');
});

test('auto: a bare root container gets all three steps and nothing is refused', () => {
  const plan = planSetup(BARE);
  assert.deepEqual(plan.problems, []);
  assert.deepEqual(plan.steps, [
    { step: 'user', name: 'tillgate' },
    { step: 'gitleaks', gobin: '/usr/local/bin', module: GITLEAKS_MODULE },
    { step: 'tz' },
  ]);
});

test('auto: a non-root session installs gitleaks into its GOPATH, and nothing is done for a met condition', () => {
  const plan = planSetup({ ...BARE, uid: 1000, env: { TZ: CLOUD_TZ }, gopath: '/home/u/go' });
  assert.deepEqual(plan.steps, [{ step: 'gitleaks', gobin: '/home/u/go/bin', module: GITLEAKS_MODULE }]);
  assert.deepEqual(planSetup({ ...GOOD, go: null }), { steps: [], problems: [] });
});

test('auto: the gitleaks folder and module are settings', () => {
  const env = { TILL_GATE_CLOUD_GOBIN: '/opt/bin', TILL_GATE_CLOUD_GITLEAKS_MODULE: 'github.com/gitleaks/gitleaks/v8@v8.29.0' };
  assert.deepEqual(planSetup({ ...BARE, env }).steps[1], { step: 'gitleaks', gobin: '/opt/bin', module: 'github.com/gitleaks/gitleaks/v8@v8.29.0' });
});

test('check mode only checks: every unmet condition is a refusal, no step is taken', () => {
  const plan = planSetup({ ...BARE, env: { TILL_GATE_CLOUD_SETUP: 'check' } });
  assert.deepEqual(plan.steps, []);
  assert.equal(plan.problems.length, 3);
  for (const p of plan.problems) assert.match(p, /\(TILL_GATE_CLOUD_SETUP=check\)$/);
});

test('each step has its own switch; a step switched off turns its condition back into a refusal', () => {
  for (const [key, step] of [['TILL_GATE_CLOUD_SETUP_TZ', 'tz'], ['TILL_GATE_CLOUD_SETUP_GITLEAKS', 'gitleaks'], ['TILL_GATE_CLOUD_SETUP_USER', 'user']]) {
    const plan = planSetup({ ...BARE, env: { [key]: '0' } });
    assert.ok(!plan.steps.some((s) => s.step === step), `${key}=0 takes no ${step} step`);
    assert.equal(plan.steps.length, 2);
    assert.equal(plan.problems.length, 1);
    assert.match(plan.problems[0], new RegExp(`\\(${key}=0\\)$`));
  }
});

test('gitleaks cannot be installed without go, or without a folder to put it in', () => {
  assert.match(planSetup({ ...BARE, go: null }).problems[0], /no `go` on PATH/);
  assert.match(planSetup({ ...BARE, uid: 1000, gopath: null }).problems[0], /TILL_GATE_CLOUD_GOBIN/);
});

test('the setup env gives the children TZ and puts the gitleaks folder in front of PATH once', () => {
  const steps = planSetup(BARE).steps;
  assert.deepEqual(setupEnv({ PATH: '/usr/bin:/bin' }, steps), { TZ: CLOUD_TZ, PATH: '/usr/local/bin:/usr/bin:/bin' });
  assert.deepEqual(setupEnv({ PATH: '/usr/local/bin:/usr/bin' }, steps).PATH, '/usr/local/bin:/usr/bin', 'already there');
  assert.deepEqual(setupEnv({}, steps).PATH, '/usr/local/bin');
  assert.deepEqual(setupEnv({ PATH: '/x' }, []), {});
});

test('a root session runs the gate as the gate user, with the environment passed explicitly', () => {
  const vars = { TZ: CLOUD_TZ, PATH: '/usr/local/bin:/usr/bin' };
  const viaRunuser = asUserCommand({ user: 'tillgate', home: '/home/tillgate', vars, cmd: ['npm', 'run', 'gate:unlocked'], runuser: true });
  assert.deepEqual(viaRunuser, {
    file: 'runuser',
    args: ['-u', 'tillgate', '--', 'env', `TZ=${CLOUD_TZ}`, 'PATH=/usr/local/bin:/usr/bin', 'HOME=/home/tillgate', 'USER=tillgate', 'LOGNAME=tillgate', 'npm', 'run', 'gate:unlocked'],
  });
  const viaSu = asUserCommand({ user: 'tillgate', home: '/home/tillgate', vars: { X: "it's" }, cmd: ['npm', 'test'], runuser: false });
  assert.equal(viaSu.file, 'su');
  assert.deepEqual(viaSu.args.slice(0, 4), ['-s', '/bin/sh', 'tillgate', '-c']);
  assert.equal(viaSu.args[4], "'env' 'X=it'\\''s' 'HOME=/home/tillgate' 'USER=tillgate' 'LOGNAME=tillgate' 'npm' 'test'", 'shell-quoted, a quote included');
});

test('the test concurrency defaults to the core count; a set TILL_TEST_CONCURRENCY wins', () => {
  assert.equal(cloudConcurrency({}, 4), '4');
  assert.equal(cloudConcurrency({}, 16), '16');
  assert.equal(cloudConcurrency({ TILL_TEST_CONCURRENCY: '3' }, 16), '3');
  assert.equal(cloudConcurrency({ TILL_TEST_CONCURRENCY: '' }, 8), '8');
  assert.equal(cloudConcurrency({ TILL_TEST_CONCURRENCY: 'many' }, 8), '8', 'junk falls back to the cores');
  assert.equal(cloudConcurrency({ TILL_TEST_CONCURRENCY: '0' }, 8), '8');
  assert.equal(cloudConcurrency({}, 0), '1');
});

// ---- the counts and the format ----------------------------------------------------------------------

test('parseCounts sums every node TAP summary block and reads the Studio vitest line', () => {
  const log = [
    '# tests 40', '# suites 3', '# pass 40', '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 1200',
    'ok 1 - something',
    '    # tests 99', // a nested line printed by a test, not a summary
    '# tests 14401', '# suites 900', '# pass 14295', '# fail 0', '# cancelled 0', '# skipped 102', '# todo 4',
    '\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[32m7137 passed\u001b[39m\u001b[22m\u001b[90m | \u001b[39m2 expected fail (7139)',
    ' Test Files  538 passed (538)',
  ].join('\n');
  const c = parseCounts(log);
  assert.equal(c.nodeRuns, 2);
  assert.deepEqual(c.node, { tests: 14441, suites: 903, pass: 14335, fail: 0, cancelled: 0, skipped: 102, todo: 4 });
  assert.deepEqual(c.studio, { tests: 7139, passed: 7137, expected_fail: 2 });
});

test('parseCounts of a log without summaries is empty, not an error', () => {
  assert.deepEqual(parseCounts('npm ERR! nothing ran'), { node: {}, nodeRuns: 0, studio: null });
});

test('a receipt round-trips through its message and through git cat-file tag output', () => {
  const r = receipt();
  const message = receiptMessage(r);
  assert.ok(message.startsWith(`${RECEIPT_HEADER}\n\n{`));
  assert.deepEqual(parseReceipt(message), r);
  const catFile = `object ${COMMIT}\ntype commit\ntag green-tree/${TREE}\ntagger x <x@example.invalid> 1766000000 +0000\n\n${message}`;
  assert.deepEqual(parseReceipt(catFile), r);
});

test('parseReceipt refuses anything that is not a receipt of this version', () => {
  const good = JSON.parse(JSON.stringify(receipt()));
  assert.equal(parseReceipt(''), null);
  assert.equal(parseReceipt('an ordinary tag message'), null);
  assert.equal(parseReceipt(`${RECEIPT_HEADER}\n\n{not json`), null);
  assert.equal(parseReceipt(`${RECEIPT_HEADER}\n\n${JSON.stringify({ ...good, version: 2 })}`), null);
  assert.equal(parseReceipt(`${RECEIPT_HEADER}\n\n${JSON.stringify({ ...good, tree: 'abc' })}`), null);
  assert.equal(parseReceipt(`${RECEIPT_HEADER}\n\n${JSON.stringify({ ...good, kinds: 'gate' })}`), null);
});

test('buildReceipt records a passing gate and refuses short ids', () => {
  const r = receipt();
  assert.equal(r.exitCode, 0);
  assert.equal(r.version, 1);
  assert.throws(() => receipt({ commit: 'abc' }), /full commit and tree sha/);
  assert.throws(() => receipt({ tree: '' }), /full commit and tree sha/);
});

test('git mktag accepts the receipt tag, and the tag reads back as the receipt it was written from', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-receipt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ids = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
  const g = (/** @type {string[]} */ args, /** @type {string} */ input = '') =>
    execFileSync('git', args, { cwd: dir, input, encoding: 'utf8', env: cleanGitEnv(ids) }).trim();
  g(['init', '-q']);
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  g(['add', 'a.txt']);
  g(['commit', '-q', '-m', 'one']);
  const commit = g(['rev-parse', 'HEAD']);
  const tree = g(['rev-parse', 'HEAD^{tree}']);
  const r = receipt({ commit, tree });
  const tag = g(['mktag'], receiptTagText({ commit, ident: 't <t@example.invalid> 1766000000 +0000', receipt: r }));
  g(['update-ref', receiptRef(tree), tag]);
  assert.deepEqual(parseReceipt(g(['cat-file', 'tag', receiptRef(tree)])), r);
  assert.equal(g(['rev-parse', `${receiptRef(tree)}^{commit}^{tree}`]), tree, 'the tag points at the commit that carries the tree');
});

test('formatDuration reads as minutes, hours past the hour', () => {
  assert.equal(formatDuration(3312), '55 min');
  assert.equal(formatDuration(29), '0 min');
  assert.equal(formatDuration(5700), '1 h 35 min');
  assert.equal(formatDuration(Number.NaN), '? min');
});

// ---- the hook's decision ------------------------------------------------------------------------------

test('a receipt for exactly the pushed tree is accepted, with the line the owner asked for', () => {
  const d = receiptDecision({ env: {}, pushedTree: TREE, receipt: receipt(), taggedTree: TREE, localPlatform: 'linux' });
  assert.equal(d.fillPlatform, false, 'same platform: nothing to fill');
  assert.equal(d.accept, true);
  assert.equal(d.runWeb, false);
  assert.equal(d.reason, '');
  assert.equal(d.line, 'pre-push: cloud receipt for tree aaaaaaaaaa (2026-12-21 20:55 UTC, 55 min) accepted: tagged by unknown, ran on linux 4 CPUs, 2026-12-21 20:00 to 2026-12-21 20:55 UTC');
  const named = receiptDecision({ env: {}, pushedTree: TREE, receipt: receipt(), taggedTree: TREE, tagger: 'gate <g@example.invalid>', localPlatform: 'linux' });
  assert.match(named.line, /accepted: tagged by gate <g@example\.invalid>, ran on linux 4 CPUs/);
});

test('a receipt without the website build is accepted, and the website still builds locally', () => {
  const d = receiptDecision({ env: {}, pushedTree: TREE, receipt: receipt({ kinds: ['gate'] }), taggedTree: TREE });
  assert.equal(d.accept, true);
  assert.equal(d.runWeb, true);
});

test('TILL_GATE_CLOUD_RECEIPT=ignore runs the long suite locally even with a perfect receipt', () => {
  const d = receiptDecision({ env: { TILL_GATE_CLOUD_RECEIPT: 'ignore' }, pushedTree: TREE, receipt: receipt(), taggedTree: TREE });
  assert.equal(d.accept, false);
  assert.match(d.line, /^pre-push: no cloud receipt used for tree aaaaaaaaaa: TILL_GATE_CLOUD_RECEIPT=ignore/);
});

test('no receipt, a receipt for another tree, or a tag on a commit with another tree is never accepted', () => {
  /** @type {Array<[{ receipt: any, taggedTree: string | null }, RegExp]>} */
  const cases = [
    [{ receipt: null, taggedTree: null }, /none on origin/],
    [{ receipt: receipt({ tree: OTHER }), taggedTree: TREE }, /the receipt names tree bbbbbbbbbb/],
    [{ receipt: receipt(), taggedTree: OTHER }, /does not carry this tree/],
    [{ receipt: receipt(), taggedTree: null }, /does not carry this tree/],
  ];
  for (const [found, why] of cases) {
    const d = receiptDecision({ env: {}, pushedTree: TREE, ...found });
    assert.equal(d.accept, false);
    assert.match(d.reason, why);
  }
});

test('a receipt that does not record a passing full gate is never accepted', () => {
  const failed = { ...receipt(), exitCode: 1 };
  assert.equal(receiptDecision({ env: {}, pushedTree: TREE, receipt: failed, taggedTree: TREE }).accept, false);
  const webOnly = receipt({ kinds: ['web'] });
  assert.match(receiptDecision({ env: {}, pushedTree: TREE, receipt: webOnly, taggedTree: TREE }).reason, /does not cover the full gate/);
});

test('a promotion keeps its local full gate by default; TILL_GATE_CLOUD_RECEIPT_PROMOTION=accept lets the receipt in', () => {
  const base = { pushedTree: TREE, receipt: receipt(), taggedTree: TREE, promotion: true };
  const d = receiptDecision({ env: {}, ...base });
  assert.equal(d.accept, false);
  assert.match(d.reason, /promotion to staging or main keeps its local full gate \(TILL_GATE_CLOUD_RECEIPT_PROMOTION=ignore\)/);
  assert.equal(receiptDecision({ env: { TILL_GATE_CLOUD_RECEIPT_PROMOTION: 'accept' }, ...base }).accept, true);
  const typo = receiptDecision({ env: { TILL_GATE_CLOUD_RECEIPT_PROMOTION: 'acept' }, ...base });
  assert.equal(typo.accept, false, 'unknown fails closed');
  assert.equal(typo.warnings.length, 1);
  assert.equal(receiptDecision({ env: {}, ...base, promotion: false }).accept, true, 'develop is not a promotion');
  assert.deepEqual(promotionSetting({}), { value: 'ignore', warning: null });
});

test('receipts are unsigned: the provenance is shown, and the reserved SIGNED=on accepts nothing (critic M2)', () => {
  const catFile = `object ${COMMIT}\ntype commit\ntag green-tree/${TREE}\ntagger Gate Bot <gate@example.invalid> 1766000000 +0000\n\nmsg`;
  assert.equal(parseTagger(catFile), 'Gate Bot <gate@example.invalid>');
  assert.equal(parseTagger('no tagger here'), null);
  const full = receipt({ host: { platform: 'linux', arch: 'x64', cpus: 4, user: 'tillgate' } });
  assert.equal(provenance(full, 'Gate Bot <gate@example.invalid>'),
    'tagged by Gate Bot <gate@example.invalid>, ran on linux/x64 4 CPUs as tillgate, 2026-12-21 20:00 to 2026-12-21 20:55 UTC');
  assert.deepEqual(signedSetting({}), { value: 'off', warning: null });
  const on = receiptDecision({ env: { TILL_GATE_CLOUD_RECEIPT_SIGNED: 'on' }, pushedTree: TREE, receipt: receipt(), taggedTree: TREE });
  assert.equal(on.accept, false);
  assert.match(on.reason, /reserved: signed receipts are not implemented yet/);
  const typo = receiptDecision({ env: { TILL_GATE_CLOUD_RECEIPT_SIGNED: 'maybe' }, pushedTree: TREE, receipt: receipt(), taggedTree: TREE });
  assert.equal(typo.accept, false, 'unknown fails closed to on');
});

test('origin is asked for a receipt with a time limit, 30 s by default (critic L3)', () => {
  assert.deepEqual(receiptTimeoutMs({}), { value: 30000, warning: null });
  assert.deepEqual(receiptTimeoutMs({ TILL_GATE_CLOUD_RECEIPT_TIMEOUT_MS: '5000' }), { value: 5000, warning: null });
  for (const bad of ['0', '-1', 'soon', '1.5']) {
    const r = receiptTimeoutMs({ TILL_GATE_CLOUD_RECEIPT_TIMEOUT_MS: bad });
    assert.equal(r.value, 30000, bad);
    assert.match(String(r.warning), /not a positive number of ms/);
  }
  const hook = readFileSync(new URL('../../scripts/pre-push-gate.mjs', import.meta.url), 'utf8');
  // Every origin call of the lookup carries the limit: proven on a recording runner in receipt-branch.test.mjs.
  assert.match(hook, /fetchReceiptFrom\(gitRun, tree, \{ timeoutMs: receiptTimeoutMs\(process\.env\)\.value,/);
  assert.match(hook, /timeout: opts\.timeout, killSignal: 'SIGKILL'/);
});

// ---- platforms (critic M1) -------------------------------------------------------------------------------

test('a receipt from another platform: fill (default) runs the platform suites here, any accepts, same refuses', () => {
  const base = { pushedTree: TREE, receipt: receipt(), taggedTree: TREE, localPlatform: 'darwin' };
  const fill = receiptDecision({ env: {}, ...base });
  assert.equal(fill.accept, true);
  assert.equal(fill.fillPlatform, true);
  assert.match(fill.line, /; it ran on linux, so the darwin platform suites run here first$/);
  const any = receiptDecision({ env: { TILL_GATE_CLOUD_RECEIPT_PLATFORM: 'any' }, ...base });
  assert.deepEqual([any.accept, any.fillPlatform], [true, false]);
  const same = receiptDecision({ env: { TILL_GATE_CLOUD_RECEIPT_PLATFORM: 'same' }, ...base });
  assert.equal(same.accept, false);
  assert.match(same.reason, /it ran on linux, this machine is darwin \(TILL_GATE_CLOUD_RECEIPT_PLATFORM=same\)/);
  const typo = receiptDecision({ env: { TILL_GATE_CLOUD_RECEIPT_PLATFORM: 'fil' }, ...base });
  assert.equal(typo.accept, false, 'unknown fails closed to same');
  assert.equal(typo.warnings.length, 1);
  assert.deepEqual(platformSetting({}), { value: 'fill', warning: null });
  const noHost = receiptDecision({ env: {}, ...base, localPlatform: 'linux', receipt: receipt({ host: {} }) });
  assert.equal(noHost.fillPlatform, true, 'a receipt that does not say its platform counts as another platform');
});

test('platformSuites finds platform conditions in code lines, never in comments', () => {
  const src = {
    'a.test.mjs': "test('x', { skip: process.platform !== 'darwin' }, () => {});",
    'b.test.mjs': '// process.platform is mentioned in prose only\n * darwin in a block comment',
    'c.test.mjs': "const r = spawnSync('lsof', ['-p', pid]);",
    'd.test.mjs': "assert.equal(1, 1);",
    'e.test.mjs': "if (platform() === 'linux') {}",
  };
  assert.deepEqual(platformSuites(Object.keys(src), (f) => src[/** @type {keyof typeof src} */ (f)]), ['a.test.mjs', 'c.test.mjs', 'e.test.mjs']);
  assert.ok(PLATFORM_CONDITION.test('F_FULLFSYNC'));
});

// The suites a receipt from another platform leaves to this machine, derived by grep on 21.12.2026. When this list
// changes, a suite gained or lost a platform condition: the hook already follows the code (it derives the list from
// the tree it gates, so a new one is filled at once), and this pin makes the change visible. Update it deliberately.
const PINNED_PLATFORM_SUITES = [
  'test/api/book-adopt.test.mjs',
  'test/api/critic-aux-durability-r5.test.mjs',
  'test/api/ebics-keystore-unlock.test.mjs',
  'test/api/studio-key-d166.test.mjs',
  'test/api/up-open-argv-critic-r1.test.mjs',
  'test/api/up-open-argv-critic-r2.test.mjs',
  'test/api/up-open-argv.test.mjs',
  'test/core/durable-file-helpers.test.mjs',
  'test/core/store-durability.test.mjs',
  'test/data/backup-durability.test.mjs',
  'test/data/book-scratch.test.mjs',
  'test/egress/allowed-lsof.test.mjs',
  'test/egress/self-test.test.mjs',
  'test/landscape/critic-aux-durability-r4.test.mjs',
  'test/mail/critic-aux-durability-r2.test.mjs',
  'test/mail/critic-port-aux-durability-r1.test.mjs',
  'test/mail/mbox-busy-check-preflight.test.mjs',
  'test/mail/mbox-client-guard-setting.test.mjs',
  'test/mail/mbox-replace-draft.test.mjs',
  'test/onboarding/stdio-agent-presence.test.mjs',
  'test/ops/till-server.test.mjs',
  'test/packaging/desktop-lib.test.mjs',
  'test/packaging/mcpb.test.mjs',
  'test/plugins/sandbox-host.test.mjs',
  'test/releases/repair-host.test.mjs',
  'test/releases/repair-installer.test.mjs',
  'test/releases/repair-switch.test.mjs',
  'test/scripts/cloud-receipt.test.mjs',
  'test/shop/shop-channel-port.test.mjs',
  'test/upgrade/pre-upgrade-backup.test.mjs',
  'test/web/journeys.test.mjs',
  'test/web/outbound-connections.test.mjs',
];

test('the platform-conditional suites are pinned: a new platform condition in test/ is seen (fail closed)', () => {
  const root = new URL('../../', import.meta.url);
  /** @type {string[]} */
  const files = [];
  for (const entry of readdirSync(new URL('test/', root), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.test.mjs')) files.push(`test/${entry.name}`);
    else if (entry.isDirectory()) {
      for (const name of readdirSync(new URL(`test/${entry.name}/`, root))) if (name.endsWith('.test.mjs')) files.push(`test/${entry.name}/${name}`);
    }
  }
  const found = platformSuites(files.sort(), (f) => readFileSync(new URL(f, root), 'utf8'));
  assert.deepEqual(found, PINNED_PLATFORM_SUITES, 'a suite gained or lost a platform condition: review it and update PINNED_PLATFORM_SUITES');
  for (const critic of ['test/plugins/sandbox-host.test.mjs', 'test/data/backup-durability.test.mjs', 'test/mail/critic-aux-durability-r2.test.mjs']) {
    assert.ok(found.includes(critic), `${critic} is darwin-only in part (critic M1)`);
  }
});

// ---- ratchet on the scripts ------------------------------------------------------------------------------

test('the hook asks for a receipt only where it would run the full gate, and still runs the fast lane', () => {
  const hook = readFileSync(new URL('../../scripts/pre-push-gate.mjs', import.meta.url), 'utf8');
  assert.match(hook, /const cloud = lane === 'full' && trees\.size === 1 \? cloudDecision\(\[\.\.\.trees\]\[0\], promotion\)/, 'only the full lane, only one pushed tree, promotions marked');
  assert.match(hook, /function runWithReceipt\([^)]*\) \{\n  if \(!runFast\(paths, tip\)\) return false;/, 'the fast lane still runs with a receipt');
  assert.match(hook, /if \(receiptRun && !receiptRun\.runWeb && !receiptRun\.fillPlatform\) \{\n      markGreenByReceipt\(target, cloud\.text\);/, 'the background gate moves develop-green on a full same-platform receipt');
  assert.match(hook, /function markGreenByReceipt\(sha, text\) \{\n  moveGreen\(sha\);/);
  assert.match(hook, /\? \(!receiptRun\.fillPlatform \|\| runPlatformSuites\(dir, options\.env\)\) && \(!receiptRun\.runWeb \|\| web\(\)\)/, 'the background gate fills the platform suites and the website in its fresh checkout');
  assert.match(hook, /if \(fillPlatform && !runPlatformSuites\(ROOT, \{\}, fastPhases\(paths\)\.node\)\) return false;/, 'the blocking push fills them too');
  assert.match(hook, /if \(!downloadFlipOk\(/, 'the download check stays');
  assert.match(hook, /cloud receipt: tree/, "gate:status shows the receipt of develop's tip");
  assert.match(hook, /const found = tipTree && mode\.value === 'accept' \? fetchReceipt\(tipTree\) : null;/, 'gate:status asks origin only under accept (critic L2)');
});

test('gate:cloud sets up or refuses before the gate, gates a FRESH checkout, and writes the receipt only after a green run', () => {
  const src = readFileSync(new URL('../../scripts/gate-cloud.mjs', import.meta.url), 'utf8');
  const at = (/** @type {string} */ needle) => {
    const i = src.indexOf(needle);
    assert.ok(i >= 0, `missing: ${needle}`);
    return i;
  };
  const gate = at('for (const { name, steps } of STAGES)');
  assert.ok(at("git(['status', '--porcelain']) !== ''") < gate, 'a dirty session checkout is refused first');
  assert.ok(at('planSetup(') < gate, 'the conditions are planned before the gate');
  assert.ok(at('if (plan.problems.length > 0)') < gate, 'an unmet condition that is not set up is refused before the gate');
  // Critic H1/M3: a fresh worktree or clone with its own npm ci; the session's checkout and .git are never chowned.
  assert.ok(at('const fresh = await freshCheckout(') < gate);
  assert.match(src, /tryGit\(\['worktree', 'add', '--detach', '--quiet', dir, commit\]\)/);
  assert.match(src, /for \(const dir of \['\.', 'app', 'web'\]\) \{\n    const ok = await run\(`npm ci/);
  assert.doesNotMatch(src, /existsSync\(join\(root, dir, 'node_modules'\)\)/, 'never reuses the session node_modules');
  assert.equal((src.match(/spawnSync\('chown'/g) ?? []).length, 1, 'one chown, in giveTo');
  assert.match(src, /function giveTo\(as, path\)/);
  for (const call of src.matchAll(/giveTo\(as, ([a-z]+)\)/g)) assert.ok(['base', 'dir', 'path'].includes(call[1]), `giveTo only the run's own dirs, not ${call[1]}`);
  assert.ok(at("if (!ok) return refuse(`the gate failed") < at("spawnSync('git', ['mktag']"), 'no receipt after a red gate');
  assert.ok(at("'rev-parse', 'HEAD']) !== commit") < at("spawnSync('git', ['mktag']"), 'the fresh checkout is checked unchanged first');
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts['gate:cloud'], 'node scripts/gate-cloud.mjs');
});

test('skip-worktree and assume-unchanged entries are found in git ls-files -v (critic L4)', () => {
  const text = ['H src/a.ts', 'S src/b.ts', 'h src/c.ts', 's src/d.ts', 'M src/e.ts', '? x', 'H path with spaces.md', ''].join('\n');
  assert.deepEqual(hiddenIndexEntries(text), ['src/b.ts', 'src/c.ts', 'src/d.ts']);
  assert.deepEqual(hiddenIndexEntries(''), []);
  const src = readFileSync(new URL('../../scripts/gate-cloud.mjs', import.meta.url), 'utf8');
  assert.ok(src.indexOf("hiddenIndexEntries(tryGit(['ls-files', '-v'])") < src.indexOf('of STAGES)'), 'checked before the gate');
});

test('on macOS gate:cloud refuses unless TILL_GATE_CLOUD_LOCAL=1, and then takes the shared gate lock (critic L5)', () => {
  assert.deepEqual(localRun({ platform: 'linux', env: {} }), { allow: true, lock: false, reason: '' });
  const mac = localRun({ platform: 'darwin', env: {} });
  assert.equal(mac.allow, false);
  assert.match(mac.reason, /TILL_GATE_CLOUD_LOCAL=1/);
  assert.equal(localRun({ platform: 'darwin', env: { TILL_GATE_CLOUD_LOCAL: 'yes' } }).allow, false, 'only 1 allows it');
  assert.deepEqual(localRun({ platform: 'darwin', env: { TILL_GATE_CLOUD_LOCAL: '1' } }), { allow: true, lock: true, reason: '' });
  assert.deepEqual(localRun({ platform: 'darwin', env: { TILL_GATE_CLOUD_LOCAL: '1', TILL_GATE_CLOUD_LOCKED: '1' } }), { allow: true, lock: false, reason: '' });
  const src = readFileSync(new URL('../../scripts/gate-cloud.mjs', import.meta.url), 'utf8');
  assert.match(src, /\[join\(here, 'pre-push-gate\.mjs'\), '--with-lock', process\.execPath, join\(here, 'gate-cloud\.mjs'\), \.\.\.argv\]/);
  assert.ok(src.indexOf('localRun(') < src.indexOf('of STAGES)'));
});

test('the counts backstop refuses a receipt the log does not support, whatever the exit code (critic L6)', () => {
  const studioOk = '      Tests  7137 passed | 2 expected fail (7139)';
  const ok = (/** @type {string} */ log) => countsBackstop(parseCounts(log), log);
  assert.deepEqual(ok(`# tests 5\n# pass 5\n# fail 0\n${studioOk}`), []);
  assert.match(ok(studioOk).join(), /no node test summary/);
  assert.match(ok('# tests 5\n# pass 5\n# fail 0').join(), /no Studio vitest summary/);
  assert.match(ok(`# tests 5\n# pass 4\n# fail 1\n${studioOk}`).join(), /count 1 failed or cancelled test\(s\) and no load retry cleared them/);
  assert.match(ok(`# tests 5\n# pass 4\n# fail 0\n# cancelled 1\n${studioOk}`).join(), /count 1 failed or cancelled/);
  const retried = `# tests 5\n# pass 4\n# fail 1\n[run-node-tests] LOAD RETRY: 1 of 1 file(s) passed alone, 0 still failing.\n# tests 1\n# pass 1\n# fail 0\n${studioOk}`;
  assert.deepEqual(ok(retried), [], 'a failure a load retry cleared is fine');
  assert.match(ok(retried.replace('0 still failing', '1 still failing')).join(), /no load retry cleared them/);
  assert.match(ok(`# tests 5\n# pass 5\n# fail 0\n      Tests  1 failed | 7136 passed (7137)`).join(), /last Studio summary counts 1 failed/);
  const studioRetried = `# tests 5\n# pass 5\n# fail 0\n      Tests  1 failed | 7136 passed (7137)\n      Tests  1 passed (1)`;
  assert.deepEqual(ok(studioRetried), [], 'the last Studio summary (the retry) decides');
  const src = readFileSync(new URL('../../scripts/gate-cloud.mjs', import.meta.url), 'utf8');
  assert.ok(src.indexOf('countsBackstop(counts, logText)') < src.indexOf("spawnSync('git', ['mktag']"), 'the backstop runs before the receipt is written');
});

test('develop-green moves on a receipt only after a local platform fill, whatever platform it claims (critic r2 L-a)', () => {
  const claimsDarwin = receiptDecision({ env: {}, pushedTree: TREE, receipt: receipt({ host: { platform: 'darwin' } }), taggedTree: TREE, localPlatform: 'darwin' });
  assert.equal(claimsDarwin.fillPlatform, false, 'the push itself trusts a same-platform claim');
  assert.equal(greenRun(claimsDarwin, {}).fillPlatform, true, 'fill (default): the background gate runs the platform suites here');
  assert.equal(greenRun(claimsDarwin, { TILL_GATE_CLOUD_RECEIPT_GREEN: 'trust' }).fillPlatform, false, 'trust: the claim is accepted');
  assert.equal(greenRun(claimsDarwin, { TILL_GATE_CLOUD_RECEIPT_GREEN: 'trsut' }).fillPlatform, true, 'unknown reads as fill');
  assert.deepEqual(greenSetting({}), { value: 'fill', warning: null });
  assert.match(String(greenSetting({ TILL_GATE_CLOUD_RECEIPT_GREEN: 'x' }).warning), /read as fill/);
  const hook = readFileSync(new URL('../../scripts/pre-push-gate.mjs', import.meta.url), 'utf8');
  assert.match(hook, /const receiptRun = cloud\.accept \? greenRun\(cloud, process\.env\) : null;/);
  assert.match(hook, /if \(receiptRun && !receiptRun\.runWeb && !receiptRun\.fillPlatform\) \{/, 'the no-local-run shortcut is reachable only under trust');
});

test('TILL_GATE_CLOUD_CHECKOUT defaults to auto; unknown reads as clone, the most isolated', () => {
  assert.deepEqual(checkoutSetting({}), { value: 'auto', warning: null });
  assert.equal(checkoutSetting({ TILL_GATE_CLOUD_CHECKOUT: 'worktree' }).value, 'worktree');
  const typo = checkoutSetting({ TILL_GATE_CLOUD_CHECKOUT: 'wortkree' });
  assert.equal(typo.value, 'clone');
  assert.match(String(typo.warning), /read as clone/);
});
