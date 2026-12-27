// The small second run after a red cloud gate (D322 point 7; scripts/lib/red-run.mjs, scripts/gate-cloud.mjs --after).
// The rules on synthetic input, then the real `gate:cloud` in a throwaway repository with a stand-in npm. Offline; every
// name, date and sha is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEMP_REPO_GIT, cleanGitEnv } from '../lib/git-env.mjs';
import { buildReceipt, receiptDecision } from '../../scripts/lib/cloud-receipt.mjs';
import { fetchReceiptFrom, fetchRed, newestRedTree, pruneReceipts } from '../../scripts/lib/receipt-git.mjs';
import { RED_BRANCH_PREFIX, STAGES, changesTheRunner, parseRed, planRepair, redMessage, redSetting, repairLimits, stageResult, withHelpers } from '../../scripts/lib/red-run.mjs';

const TREE = 'a'.repeat(40);
const COMMIT = 'b'.repeat(40);
const NOW = Date.parse('2026-12-22T08:00:00.000Z');

/** @param {Record<string, any>} [over] @returns {any} */
const red = (over = {}) => ({
  version: 1, tree: TREE, commit: COMMIT, startedAt: '2026-12-22T00:00:00.000Z', finishedAt: '2026-12-22T01:00:00.000Z', durationSec: 3600,
  stages: { typecheck: 'ok', style: 'ok', node: 'failed', studio: 'ok', web: 'ok' },
  node: ['test/banking/probe.test.mjs'], studio: [],
  chain: { fullTree: TREE, fullCommit: COMMIT, fullAt: '2026-12-22T00:00:00.000Z', steps: 0 },
  ...over,
});

/** @type {Record<string, string>} */
const SUITES = {
  'test/style/s.test.mjs': '// convention',
  'test/banking/probe.test.mjs': '// banking',
  'test/dunning/d.test.mjs': "import '../helpers/book.mjs';",
  'test/helpers/book.mjs': "import '../../dist/core/tax/rates.js';",
  'test/zz/other.test.mjs': '// other',
};
/** @param {Record<string, any>} [over] */
const plan = (over = {}) => planRepair({
  red: red(), paths: [], contained: true, nodeTests: Object.keys(SUITES).filter((f) => f.endsWith('.test.mjs')), testHelpers: ['test/helpers/book.mjs'],
  readSource: (f) => SUITES[f] ?? '', studioAudit: ['src/audit.test.ts'], exists: () => true, nowMs: NOW, env: {}, ...over,
});

test('the stages are the whole of `npm run gate:unlocked`, and the website', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(scripts['gate:unlocked'], 'npm run check && npm run gate:studio');
  assert.equal(scripts.check, 'npm run typecheck && npm run check:style && npm test');
  assert.deepEqual(STAGES.map((s) => s.steps.map((a) => a.join(' ')).join(' + ')), ['run typecheck', 'run check:style', 'test', 'run gate:studio', 'run build --prefix web + run check:aeo --prefix web']);
});

test('a second run takes the failed files, what the fix reaches (through a helper too) and the conventions, and nothing else', () => {
  const p = plan({ paths: ['src/core/tax/rates.ts'] });
  assert.ok(p.ok);
  assert.deepEqual(p.node, ['test/banking/probe.test.mjs', 'test/dunning/d.test.mjs', 'test/style/s.test.mjs']);
  assert.deepEqual(p.studio, { files: ['src/audit.test.ts'], related: ['../src/core/tax/rates.ts'] });
  assert.equal(p.chain.steps, 1);
  assert.deepEqual(withHelpers(['docs/x.md'], ['test/helpers/book.mjs'], (f) => SUITES[f] ?? ''), ['docs/x.md'], 'a docs change pulls in no helper');
});

test('a stage the red run did not finish runs in full again, and so does Studio when a file no import graph shows changed', () => {
  const p = plan({ red: red({ stages: { ...red().stages, node: 'unknown', studio: 'unknown' }, node: [] }) });
  assert.ok(p.ok);
  assert.deepEqual([p.node, p.studio], ['all', 'all']);
  const q = plan({ paths: ['app/index.html'] });
  assert.ok(q.ok);
  assert.equal(q.studio, 'all');
  const gone = plan({ exists: (/** @type {string} */ f) => f !== 'test/banking/probe.test.mjs' });
  assert.ok(gone.ok);
  assert.deepEqual([gone.gone, gone.node], [['test/banking/probe.test.mjs'], ['test/style/s.test.mjs']]);
});

test('every limit ends in the full run, with its reason', () => {
  const why = (/** @type {Record<string, any>} */ over) => {
    const p = plan(over);
    return p.ok ? 'ran' : p.reason;
  };
  assert.equal(why({}), 'ran');
  assert.match(why({ contained: false }), /not in this commit's history/);
  assert.match(why({ paths: null }), /git could not list/);
  assert.match(why({ red: red({ chain: { ...red().chain, steps: 2 } }) }), /2 second run\(s\)/);
  assert.match(why({ env: { TILL_GATE_REPAIR_MAX_STEPS: '0' } }), /MAX_STEPS=0/);
  assert.match(why({ nowMs: NOW + 41 * 3_600_000 }), /49 h old/);
  assert.match(why({ nowMs: Date.parse('2026-12-21T00:00:00.000Z') }), /h old/, 'a full run in the future is no full run');
  assert.match(why({ paths: Array.from({ length: 26 }, (_, i) => `src/core/a/m${i}.ts`) }), /26 engine files/);
  assert.equal(why({ paths: Array.from({ length: 26 }, (_, i) => `docs/m${i}.md`) }), 'ran');
  for (const p of ['scripts/x.mjs', '.githooks/pre-push', 'package.json', 'app/package-lock.json', 'tsconfig.test.json', 'app/vitest.config.ts', 'app/src/test-setup.ts']) {
    assert.ok(changesTheRunner(p), p);
    assert.match(why({ paths: [p] }), /what runs the tests/, p);
  }
  assert.equal(changesTheRunner('src/core/scripts/x.ts'), false);
  const typo = repairLimits({ TILL_GATE_REPAIR_MAX_HOURS: 'two', TILL_GATE_REPAIR_MAX_ENGINE_FILES: '-1' });
  assert.deepEqual([typo.hours, typo.engineFiles, typo.steps, typo.warnings.length], [0, 0, 2, 2], 'a typo is the strictest value');
  assert.equal(redSetting({}).value, 'all');
  assert.equal(redSetting({ TILL_GATE_CLOUD_RED: 'stop' }).value, 'stop');
});

test('a result that is not exactly what a run writes is no result', () => {
  assert.deepEqual(parseRed(redMessage(red())), red());
  for (const [what, r] of Object.entries({
    'a failed stage that names nothing': red({ node: [] }),
    'a stage missing': red({ stages: { node: 'ok' } }),
    'a file outside test/': red({ node: ['../../etc/x.test.mjs'] }),
    'an option as a file': red({ node: ['--test-only'] }),
    'a Studio path out of the app': red({ studio: ['src/../../x.test.ts'] }),
    'a short sha': red({ tree: 'abc' }),
    'no full run': red({ chain: { ...red().chain, fullAt: 'soon' } }),
    'negative steps': red({ chain: { ...red().chain, steps: -1 } }),
  })) assert.equal(parseRed(redMessage(r)), null, what);
  assert.equal(parseRed('till gate red v1 nothing'), null);
});

test('a red stage counts as finished only when its runner said so and named a file', () => {
  assert.deepEqual(stageResult(true, null), { state: 'ok', failed: [] });
  assert.deepEqual(stageResult(false, { complete: true, failed: ['b', 'a', 'a'] }), { state: 'failed', failed: ['a', 'b'] });
  for (const r of [null, {}, { complete: false, failed: ['a'] }, { complete: true, failed: [] }]) assert.equal(stageResult(false, r).state, 'unknown');
});

test('a second run counts for develop and never for a promotion, whatever the settings', () => {
  const receipt = buildReceipt({ commit: COMMIT, tree: TREE, kinds: ['gate', 'web'], node: 'v22', host: { platform: 'probeos' }, settings: {}, startedAt: '', finishedAt: '2026-12-22T09:00:00.000Z', durationSec: 60, counts: { node: {}, nodeRuns: 1, studio: null }, after: { tree: 'c'.repeat(40), fullTree: 'd'.repeat(40) } });
  const ask = (/** @type {boolean} */ promotion) => receiptDecision({ env: { TILL_GATE_CLOUD_RECEIPT_PROMOTION: 'accept', TILL_GATE_CLOUD_RECEIPT_BRANCH: 'accept' }, pushedTree: TREE, receipt, taggedTree: TREE, promotion, localPlatform: 'probeos' });
  assert.equal(ask(false).accept, true);
  assert.match(ask(false).text, /SECOND RUN after the red tree cccccccccc.*not for staging or main/);
  assert.equal(ask(true).accept, false);
  assert.match(ask(true).reason, /not a full gate/);
});

// ---- the runners' result files ---------------------------------------------------------------------------------------

test('the node runner writes what stayed red, and keeps the file from the suites it runs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'till-red-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'test'));
  const ok = "import test from 'node:test'; test('ok', () => { if (process.env.TILL_TEST_RESULT_FILE) throw new Error('leaked'); });\n";
  writeFileSync(join(dir, 'test', 'good.test.mjs'), ok);
  writeFileSync(join(dir, 'test', 'bad.test.mjs'), "import test from 'node:test'; test('no', () => { throw new Error('no'); });\n");
  const file = join(dir, 'result.json');
  const env = cleanGitEnv({ TILL_TEST_RESULT_FILE: file, TILL_TEST_RESUME: '0' });
  delete env.NODE_TEST_CONTEXT;
  const run = (/** @type {string[]} */ ...files) => {
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('../../scripts/run-node-tests.mjs', import.meta.url)), ...files], {
      cwd: dir, encoding: 'utf8', env,
    });
    return { code: r.status, result: JSON.parse(readFileSync(file, 'utf8')) };
  };
  assert.deepEqual(run('test/good.test.mjs'), { code: 0, result: { complete: true, failed: [] } });
  assert.deepEqual(run('test/good.test.mjs', 'test/bad.test.mjs'), { code: 1, result: { complete: true, failed: ['test/bad.test.mjs'] } });
});

// ---- gate:cloud itself, with a stand-in npm --------------------------------------------------------------------------

const GATE = fileURLToPath(new URL('../../scripts/gate-cloud.mjs', import.meta.url));

/** @param {import('node:test').TestContext} t */
function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-red-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'calls.log');
  // `npm`: logs its arguments; a stage is red while `<dir>/red-<stage>` exists, and that file is the runner's result.
  const npm = [
    `echo "$*" >> "${log}"`,
    'case "$1 $2" in',
    `  "test "*) echo "# tests 1"; echo "# pass 1"; echo "# fail 0"; if [ -f "${dir}/red-node" ]; then cp "${dir}/red-node" "$TILL_TEST_RESULT_FILE"; exit 1; fi;;`,
    `  "run gate:studio") echo "      Tests  1 passed (1)"; if [ -f "${dir}/red-studio" ]; then cp "${dir}/red-studio" "$TILL_STUDIO_RESULT_FILE"; exit 1; fi;;`,
    `  "run typecheck") [ -f "${dir}/red-typecheck" ] && exit 1;;`,
    'esac', 'exit 0',
  ].join('\n');
  for (const [name, body] of [['npm', npm], ['gitleaks', 'echo 8'], ['osascript', 'exit 0']]) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  // Neither root nor a Mac, so the run needs no second user and no gate lock.
  const preload = join(dir, 'preload.mjs');
  writeFileSync(preload, `process.getuid = () => 1000;\nObject.defineProperty(process, 'platform', { value: ${JSON.stringify(['lin', 'ux'].join(''))} });\n`);
  /** @type {Record<string, string>} */
  const cleared = {};
  for (const key of Object.keys(process.env)) if (key.startsWith('TILL_')) cleared[key] = '';
  for (const key of ['TILL_GATE_CLOUD_WEB', 'TILL_GATE_CLOUD_PUSH', 'TILL_GATE_CLOUD_BACKSTOP', 'TILL_GATE_PREFLIGHT']) delete cleared[key];
  const base = { ...TEMP_REPO_GIT, ...cleared, TZ: 'Europe/Zurich', PATH: `${bin}:${process.env.PATH ?? ''}` };
  const at = join(dir, 'session');
  /** @type {import('../../scripts/lib/receipt-git.mjs').GitRun} */
  const git = (args, opts = {}) => {
    const r = spawnSync('git', args, { cwd: existsSync(at) ? at : dir, input: opts.input, encoding: 'utf8', env: cleanGitEnv({ ...base, ...(opts.env ?? {}) }) });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const must = (/** @type {string[]} */ ...args) => {
    const r = git(args);
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  must('init', '-q', '--bare', join(dir, 'origin.git'));
  must('clone', '-q', join(dir, 'origin.git'), at);
  const land = (/** @type {Record<string, string>} */ files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(at, path)), { recursive: true });
      writeFileSync(join(at, path), text);
    }
    must('add', '.');
    must('commit', '-q', '-m', 'probe');
    must('push', '-q', 'origin', 'HEAD:refs/heads/develop');
    must('fetch', '-q', 'origin');
    return { commit: must('rev-parse', 'HEAD'), tree: must('rev-parse', 'HEAD^{tree}') };
  };
  const gate = (/** @type {string[]} */ args = [], /** @type {Record<string, string>} */ env = {}, cwd = at) => {
    writeFileSync(log, '');
    const r = spawnSync(process.execPath, ['--import', preload, GATE, ...args], { cwd, encoding: 'utf8', env: cleanGitEnv({ ...base, TILL_GATE_CLOUD_DIR: join(dir, 'runs'), ...env }), timeout: 120_000 });
    return { code: r.status, out: `${r.stdout}${r.stderr}`, calls: readFileSync(log, 'utf8').split('\n').filter((l) => l && !l.startsWith('ci ')) };
  };
  const turn = (/** @type {string} */ stage, /** @type {unknown} */ result) => (result === null ? rmSync(join(dir, `red-${stage}`), { force: true }) : writeFileSync(join(dir, `red-${stage}`), JSON.stringify(result)));
  const receipt = (/** @type {string} */ tree) => /** @type {any} */ (fetchReceiptFrom(git, tree, { timeoutMs: 20_000, branches: true }).receipt);
  land({
    'src/core/bank/lines.ts': 'export const a = 1;\n', 'test/style/s.test.mjs': '// convention\n', 'test/bank/b.test.mjs': '// bank\n',
    'test/trip/t.test.mjs': '// trip\n', 'app/src/audit.test.tsx': '// studio\n', 'app/package.json': '{}\n', 'web/package.json': '{}\n',
  });
  return { dir, git, must, land, gate, turn, receipt };
}

test('red: every stage still runs and what failed is on origin; --after then runs only that and the fix, and its receipt counts', (t) => {
  const w = world(t);
  const night = w.land({ 'docs/night.md': 'x\n' });
  w.turn('typecheck', {});
  w.turn('node', { complete: true, failed: ['test/trip/t.test.mjs'] });
  const first = w.gate();
  assert.equal(first.code, 1, first.out);
  assert.deepEqual(first.calls, ['run typecheck', 'run check:style', 'test', 'run gate:studio', 'run build --prefix web', 'run check:aeo --prefix web']);
  assert.match(first.out, /RED: test\/trip\/t\.test\.mjs/);
  assert.equal(w.receipt(night.tree), null, 'no receipt for a red tree');
  const result = fetchRed(w.git, night.tree, 20_000);
  assert.deepEqual([result?.stages.typecheck, result?.stages.node, result?.node, result?.chain.steps], ['failed', 'failed', ['test/trip/t.test.mjs'], 0]);

  w.turn('typecheck', null);
  w.turn('node', null);
  const fix = w.land({ 'src/core/bank/lines.ts': 'export const a = 2;\n' });
  assert.equal(newestRedTree(w.git, fix.commit, 20_000), night.tree);
  const plan = w.gate(['--check', '--after']);
  assert.match(plan.out, /node suites: 3 of 3/);
  assert.deepEqual(plan.calls, [], '--check runs nothing');
  const second = w.gate(['--after']);
  assert.equal(second.code, 0, second.out);
  assert.deepEqual(second.calls, [
    'run typecheck', 'run check:style', 'test -- test/bank/b.test.mjs test/style/s.test.mjs test/trip/t.test.mjs',
    'run gate:studio -- --related ../src/core/bank/lines.ts', 'run build --prefix web', 'run check:aeo --prefix web',
  ]);
  const r = w.receipt(fix.tree);
  assert.deepEqual([r.after.tree, r.after.fullTree, r.after.steps, r.after.changedFiles, r.kinds], [night.tree, night.tree, 1, 1, ['gate', 'web']]);
});

test('red again: the next second run rests on the same full run, and after two of them the full gate runs by itself', (t) => {
  const w = world(t);
  const night = w.land({ 'docs/night.md': 'x\n' });
  w.turn('node', { complete: true, failed: ['test/trip/t.test.mjs'] });
  w.gate();
  for (const [i, step] of [1, 2].entries()) {
    const at = w.land({ [`docs/fix${i}.md`]: 'x\n' });
    const r = w.gate(['--after']);
    assert.equal(r.code, 1);
    assert.equal(r.calls.filter((c) => c.startsWith('test -- ')).length, 1, 'a second run');
    const left = fetchRed(w.git, at.tree, 20_000);
    assert.deepEqual([left?.chain.fullTree, left?.chain.steps], [night.tree, step]);
  }
  w.turn('node', null);
  const last = w.land({ 'docs/fix2.md': 'x\n' });
  const r = w.gate(['--after']);
  assert.match(r.out, /--after: the full gate runs, 2 second run\(s\)/);
  assert.ok(r.calls.includes('test'), 'every suite');
  assert.equal(r.code, 0, r.out);
  assert.equal(w.receipt(last.tree).after, undefined, 'a full run is a full receipt');
});

test('a fix branch merged after the red night is the ordinary case; an older red run named by hand is refused', (t) => {
  const w = world(t);
  const night = w.land({ 'docs/night.md': 'x\n' });
  w.turn('node', { complete: true, failed: ['test/trip/t.test.mjs'] });
  w.gate();
  w.must('checkout', '-q', '-b', 'claude/fix-probe');
  w.land({ 'docs/fix.md': 'x\n' });
  w.must('checkout', '-q', '-B', 'develop', night.commit);
  w.must('merge', '-q', '--no-ff', '--no-edit', 'claude/fix-probe');
  w.must('push', '-q', '-f', 'origin', 'develop');
  w.must('fetch', '-q', 'origin');
  assert.match(w.gate(['--check', '--after']).out, /the red run of/);
  assert.match(w.gate(['--check', '--after', night.commit]).out, /the red run of/);
  // A cloud checkout is shallow: the history is fetched when a listed red run is not in sight.
  for (const i of [1, 2, 3]) w.land({ [`docs/more${i}.md`]: 'x\n' });
  const shallow = join(w.dir, 'shallow');
  w.must('clone', '-q', '--depth', '2', '--branch', 'develop', `file://${join(w.dir, 'origin.git')}`, shallow);
  const far = w.gate(['--check', '--after'], {}, shallow).out;
  assert.match(far, /checkout is shallow, reading the rest[^]*the red run of/);
  assert.match(w.gate(['--check', '--after', 'HEAD']).out, /the full gate runs, HEAD is not the newest red run of this history/);
});

test('a run that named no file, no result at all, and a changed gate script each end in the full gate', (t) => {
  const w = world(t);
  assert.match(w.gate(['--check', '--after']).out, /the full gate runs, no red run/);
  w.turn('node', { complete: false, failed: ['test/trip/t.test.mjs'] });
  w.gate();
  w.land({ 'docs/fix.md': 'x\n' });
  assert.match(w.gate(['--check', '--after']).out, /node suites: all/);
  w.land({ 'scripts/x.mjs': '//\n' });
  assert.match(w.gate(['--check', '--after']).out, /the full gate runs, the change touches what runs the tests/);
});

test('TILL_GATE_CLOUD_RED=stop ends at the first red stage and leaves no result; an old result is pruned like a receipt', (t) => {
  const w = world(t);
  const at = w.land({ 'docs/a.md': 'x\n' });
  w.turn('typecheck', {});
  const r = w.gate([], { TILL_GATE_CLOUD_RED: 'stop' });
  assert.deepEqual([r.code, r.calls], [1, ['run typecheck']]);
  assert.match(r.out, /WITHOUT --after/, 'no result, so no second run may follow');
  assert.match(w.gate([], { TILL_GATE_CLOUD_PUSH: '0' }).out, /WITHOUT --after/);
  assert.equal(fetchRed(w.git, at.tree, 20_000), null, 'nor without a push');
  assert.equal(fetchRed(w.git, at.tree, 20_000), null);
  w.gate();
  assert.ok(fetchRed(w.git, at.tree, 20_000));
  w.land({ 'docs/b.md': 'x\n' });
  const later = Math.floor(Date.now() / 1000) + 20 * 86_400;
  const pruned = pruneReceipts(w.git, { keepDays: 14, keepTree: null, nowSec: later, timeoutMs: 20_000 });
  assert.deepEqual(pruned.removed, [`${RED_BRANCH_PREFIX}${at.tree}`]);
});
