// Critic r1 of the receipt BRANCH (D308 follow-up, 22.12.2026), branch claude/gate-receipt-branch-c at e8eed3647.
// Probes by a NON-author: what counts as TESTED. A branch any cloud session can push must never stand in for a gate
// run without the owner's TILL_GATE_CLOUD_RECEIPT_BRANCH=accept; with accept, forged or stale copies must still fail;
// the prune must never delete what it must keep, nor delete while unsure; a hung origin must never hang the hook.
// The four LOW findings were fixed forward (L1 to L4); their tests now run. Report: docs/planning/critics/gate-receipt-branch-critic-r1.md.
// Offline: temp bare repos only, nothing is pushed anywhere else. Every sha, name and date is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEMP_REPO_GIT, cleanGitEnv } from '../lib/git-env.mjs';
import {
  branchSetting,
  buildReceipt,
  keepDaysSetting,
  parseReceipt,
  provenance,
  receiptBranchLocalRef,
  receiptBranchRef,
  receiptDecision,
  receiptMessage,
  receiptRef,
  receiptTagText,
} from '../../scripts/lib/cloud-receipt.mjs';
import { fetchReceiptFrom, listReceipts, pruneReceipts, writeReceiptCommit } from '../../scripts/lib/receipt-git.mjs';
import * as preflight from '../../scripts/lib/gate-preflight.mjs';

const HOOK = fileURLToPath(new URL('../../scripts/pre-push-gate.mjs', import.meta.url));
const DAY = 86_400;
const NOW = 1_766_400_000;
const LIMIT = { timeoutMs: 20_000, branches: true };
const ACCEPT = { TILL_GATE_CLOUD_RECEIPT_BRANCH: 'accept' };

/** The inherited environment minus every receipt and preflight setting the person running the tests may have set. */
function neutral(/** @type {Record<string, string>} */ extra = {}) {
  /** @type {Record<string, string>} */
  const cleared = {};
  for (const key of Object.keys(process.env)) if (key.startsWith('TILL_GATE_')) cleared[key] = '';
  return { ...TEMP_REPO_GIT, ...cleared, ...extra };
}
/** An empty setting reads as its default. */
const neutralEnv = (/** @type {Record<string, string>} */ extra = {}) => cleanGitEnv(neutral(extra));

/** @param {string} commit @param {string} tree @param {Record<string, unknown>} [over] */
function receiptFor(commit, tree, over = {}) {
  return {
    ...buildReceipt({
      commit,
      tree,
      kinds: ['gate', 'web'],
      node: 'v22.0.0',
      host: { platform: 'probeos', cpus: 2 },
      settings: {},
      startedAt: '2026-12-20T07:00:00.000Z',
      finishedAt: '2026-12-20T08:00:00.000Z',
      durationSec: 3600,
      counts: { node: { tests: 3, pass: 3 }, nodeRuns: 1, studio: null },
    }),
    ...over,
  };
}

/**
 * A bare origin; a session clone with `base` on develop and an engine commit `work` on claude/probe-work; a machine
 * clone (the owner's checkout whose hook reads receipts). No hooks anywhere (TEMP_REPO_GIT points hooksPath at null).
 * @param {import('node:test').TestContext} t
 */
function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'till-critic-r1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = join(dir, 'origin.git');
  /** @param {string} cwd @returns {import('../../scripts/lib/receipt-git.mjs').GitRun} */
  const runIn = (cwd) => (args, opts = {}) => {
    const r = spawnSync('git', args, { cwd, input: opts.input, encoding: 'utf8', env: cleanGitEnv(neutral(opts.env ?? {})), timeout: opts.timeout });
    return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const must = (/** @type {ReturnType<typeof runIn>} */ run, /** @type {string[]} */ args, /** @type {{ input?: string, env?: Record<string, string> }} */ opts = {}) => {
    const r = run(args, opts);
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  // The real origin tells `<tree>` and `<TREE>` apart. A bare repo that keeps refs as files does so only where the file
  // system does; macOS folds letter case and git then refuses the second ref («reference already exists»). There this
  // origin keeps its refs in a reftable, so both names exist at once and every probe runs on every platform.
  const foldsCase = existsSync(dir.replace(/till-critic-r1-/, 'TILL-CRITIC-R1-'));
  must(runIn(dir), ['init', '-q', '--bare', ...(foldsCase ? ['--ref-format=reftable'] : []), origin]);
  const sDir = join(dir, 'session');
  must(runIn(dir), ['clone', '-q', origin, sDir]);
  const s = runIn(sDir);
  writeFileSync(join(sDir, 'README.md'), 'Probe AG ledger\n');
  must(s, ['add', '.']);
  must(s, ['commit', '-q', '-m', 'base']);
  must(s, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
  const base = must(s, ['rev-parse', 'HEAD']);
  mkdirSync(join(sDir, 'src'));
  writeFileSync(join(sDir, 'src', 'probe.ts'), 'export const probe = 1;\n');
  must(s, ['add', '.']);
  must(s, ['commit', '-q', '-m', 'feat(probe): an engine change']);
  must(s, ['push', '-q', 'origin', 'HEAD:refs/heads/claude/probe-work']);
  const commit = must(s, ['rev-parse', 'HEAD']);
  const tree = must(s, ['rev-parse', 'HEAD^{tree}']);
  const mDir = join(dir, 'machine');
  must(runIn(dir), ['clone', '-q', origin, mDir]);
  const m = runIn(mDir);
  must(m, ['fetch', '-q', 'origin', 'claude/probe-work']);
  /** A commit object in the session clone. @param {string} t @param {string[]} parents @param {string} message @param {Record<string, string>} [env] */
  const commitTree = (t, parents, message, env = {}) => must(s, ['commit-tree', t, ...parents.flatMap((p) => ['-p', p]), '-F', '-'], { input: message, env });
  const pushTo = (/** @type {string} */ sha, /** @type {string} */ ref) => must(s, ['push', '-q', '-f', 'origin', `${sha}:${ref}`]);
  const onOrigin = (/** @type {string} */ ref) => runIn(origin)(['rev-parse', '--verify', '-q', ref]).status === 0;
  return { dir, origin, sDir, mDir, s, m, must, runIn, base, commit, tree, commitTree, pushTo, onOrigin };
}

/** The real hook, as `npm run gate:plan` / `gate:status` start it, in the machine clone. */
function hook(/** @type {ReturnType<typeof world>} */ w, /** @type {string[]} */ args, /** @type {Record<string, string>} */ env = {}) {
  const r = spawnSync(process.execPath, [HOOK, ...args], { cwd: w.mDir, encoding: 'utf8', env: neutralEnv(env), timeout: 60_000 });
  return `${r.stdout}${r.stderr}`;
}

// ---- 1. default settings: a branch never stands in for a gate run ---------------------------------------------------

// D322 (owner, 22.12.2026) made `accept` the default for develop: this holds for `ignore`, a mistyped value, and every promotion.
test('turned off or mistyped: a perfect receipt branch is never used by the fetch, the decision, the real hook or gate:status; by default never for a promotion', (t) => {
  const w = world(t);
  const r = receiptFor(w.commit, w.tree);
  w.pushTo(writeReceiptCommit(w.s, r) ?? '', receiptBranchRef(w.tree));
  // Sanity: the same receipt IS usable with the owner's accept, so every refusal below is the setting, not the read.
  const opted = fetchReceiptFrom(w.m, w.tree, LIMIT);
  assert.equal(receiptDecision({ env: ACCEPT, pushedTree: w.tree, localPlatform: 'probeos', ...opted }).accept, true);

  const byDefault = receiptDecision({ env: { TILL_GATE_CLOUD_RECEIPT_PROMOTION: 'accept' }, promotion: true, pushedTree: w.tree, localPlatform: 'probeos', ...opted });
  assert.equal(byDefault.accept, false, 'a promotion under the defaults');
  for (const value of ['ignore', 'true', 'yes', 'accepted', 'acept', 'accept,', 'tag', 'branch']) {
    const env = { TILL_GATE_CLOUD_RECEIPT_BRANCH: value };
    assert.equal(branchSetting(env).value, 'ignore', String(value));
    const found = fetchReceiptFrom(w.m, w.tree, { timeoutMs: 20_000, branches: branchSetting(env).value === 'accept' });
    assert.equal(found.receipt, null, `the fetch reads no branch under ${String(value)}`);
    // Defence in depth: even a caller that fetched the branch gets a refusal from the decision under that env.
    const d = receiptDecision({ env, pushedTree: w.tree, localPlatform: 'probeos', ...opted });
    assert.equal(d.accept, false, String(value));
    // And a promotion, whatever the promotion setting says.
    const p = receiptDecision({ env: { ...env, TILL_GATE_CLOUD_RECEIPT_PROMOTION: 'accept' }, promotion: true, pushedTree: w.tree, localPlatform: 'probeos', ...opted });
    assert.equal(p.accept, false, `promotion under ${String(value)}`);
  }

  // The real hook, end to end (gate:plan) with the gate BEFORE develop (D322 made `after` the default, where develop
  // asks no receipt at push time): the engine change takes the full lane, the branch is not used.
  const OFF = { TILL_GATE_CLOUD_RECEIPT_BRANCH: 'ignore' };
  const before = { TILL_GATE_DEVELOP: 'before', ...OFF };
  const plan = ['--plan', '--from', w.base, '--to', w.commit];
  const off = hook(w, plan, before);
  assert.match(off, /FULL lane/);
  assert.match(off, /no cloud receipt used for tree [0-9a-f]{10}: none on origin/);
  assert.match(off, /would run: npm run gate/);
  for (const ref of ['main', 'staging']) {
    const promo = hook(w, [...plan, '--ref', ref], { TILL_GATE_CLOUD_RECEIPT_PROMOTION: 'accept' });
    assert.doesNotMatch(promo, /accepted/, ref);
  }
  const on = hook(w, plan, { ...before, ...ACCEPT });
  assert.match(on, /accepted: .*carried by the branch claude\/green-tree\//);

  // gate:status on a develop whose tip carries the tree: counted, never shown as develop's receipt.
  w.must(w.s, ['push', '-q', 'origin', `${w.commit}:refs/heads/develop`]);
  const status = hook(w, ['--status'], OFF);
  assert.doesNotMatch(status, /^cloud receipt: tree/m);
  assert.match(status, /cloud receipts on origin: 1 \(0 tags, 1 branch\) \(branches not used/);
  assert.match(hook(w, ['--status'], ACCEPT), /^cloud receipt: tree [0-9a-f]{10}, commit/m);
});

// ---- 2. with accept: stale, planted and forged copies ---------------------------------------------------------------

test('accept: a planted or stale local copy under refs/till/green-branch/ is never read', (t) => {
  const w = world(t);
  const perfect = receiptFor(w.commit, w.tree);
  const local = receiptBranchLocalRef(w.tree);
  // Planted on the machine, nothing on origin.
  const planted = writeReceiptCommit(w.m, perfect) ?? '';
  w.must(w.m, ['update-ref', local, planted]);
  assert.equal(fetchReceiptFrom(w.m, w.tree, LIMIT).receipt, null, 'origin holds no branch: none');
  // Origin holds a red receipt: the fetch overwrites the planted copy, and the red one is what the decision sees.
  w.pushTo(w.commitTree(w.tree, [w.commit], receiptMessage({ ...perfect, exitCode: 1 })), receiptBranchRef(w.tree));
  const red = fetchReceiptFrom(w.m, w.tree, LIMIT);
  assert.equal(red.receipt?.exitCode, 1);
  assert.equal(receiptDecision({ env: ACCEPT, pushedTree: w.tree, localPlatform: 'probeos', ...red }).accept, false);
  // Origin lists the branch, but the fetch fails: the planted perfect copy must not be read (mutant M5).
  w.must(w.m, ['update-ref', local, planted]);
  /** @type {import('../../scripts/lib/receipt-git.mjs').GitRun} */
  const fetchFails = (args, opts) => (args[0] === 'fetch' ? { status: 128, stdout: '', stderr: 'fatal: probe' } : w.m(args, opts));
  assert.equal(fetchReceiptFrom(fetchFails, w.tree, LIMIT).receipt, null);
  /** @type {import('../../scripts/lib/receipt-git.mjs').GitRun} */
  const fetchTimesOut = (args, opts) => (args[0] === 'fetch' ? { status: null, stdout: '', stderr: '' } : w.m(args, opts));
  assert.equal(fetchReceiptFrom(fetchTimesOut, w.tree, LIMIT).receipt, null);
});

test('accept: ref names a cloud session can push that tail-match the receipt refs never stand in', (t) => {
  const w = world(t);
  const perfect = receiptFor(w.commit, w.tree);
  const sha = w.commitTree(w.tree, [w.commit], receiptMessage(perfect));
  // `git ls-remote origin <pattern>` matches by tail, so these are LISTED for the receipt refs, but never fetched.
  for (const name of [`refs/heads/claude/x/refs/heads/claude/green-tree/${w.tree}`, `refs/heads/claude/x/refs/till/green-tree/${w.tree}`]) w.pushTo(sha, name);
  const listed = w.m(['ls-remote', 'origin', receiptBranchRef(w.tree), receiptRef(w.tree)]).stdout.trim().split('\n').filter(Boolean);
  assert.equal(listed.length, 2, 'both decoys tail-match');
  for (const branches of [true, false]) assert.equal(fetchReceiptFrom(w.m, w.tree, { timeoutMs: 20_000, branches }).receipt, null, `branches ${branches}`);
  // An upper-case twin of the tree name is another ref.
  w.pushTo(sha, `refs/heads/claude/green-tree/${w.tree.toUpperCase()}`);
  assert.equal(fetchReceiptFrom(w.m, w.tree, LIMIT).receipt, null);
  // Git itself refuses an annotated tag object under refs/heads, so a branch can never pose as a tag receipt.
  const tag = w.must(w.s, ['mktag'], { input: receiptTagText({ commit: w.commit, ident: 'Probe <probe@example.invalid> 1766000000 +0000', receipt: perfect }) });
  assert.notEqual(w.s(['push', '-q', 'origin', `${tag}:refs/heads/claude/green-tree/${w.tree}`]).status, 0);
});

test('accept: a readable tag wins over the branch, red or for another tree; an unreadable tag falls through', (t) => {
  const w = world(t);
  const perfect = receiptFor(w.commit, w.tree);
  w.pushTo(w.commitTree(w.tree, [w.commit], receiptMessage(perfect)), receiptBranchRef(w.tree));
  const pushTag = (/** @type {Record<string, unknown>} */ r) => {
    const text = receiptTagText({ commit: w.commit, ident: 'Probe <probe@example.invalid> 1766000000 +0000', receipt: /** @type {any} */ (r) });
    const sha = w.must(w.s, ['mktag'], { input: text });
    w.pushTo(sha, receiptRef(w.tree));
  };
  const decide = () => {
    const found = fetchReceiptFrom(w.m, w.tree, LIMIT);
    return { found, d: receiptDecision({ env: ACCEPT, pushedTree: w.tree, localPlatform: 'probeos', ...found }) };
  };
  pushTag({ ...perfect, exitCode: 1 });
  let { found, d } = decide();
  assert.deepEqual([found.carrier, d.accept], ['tag', false]);
  assert.match(d.reason, /does not record a passing gate/);
  pushTag({ ...perfect, tree: 'f'.repeat(40) });
  ({ found, d } = decide());
  assert.deepEqual([found.carrier, d.accept], ['tag', false]);
  // A tag that is not a receipt this version reads: the branch is consulted (documented: "no readable tag").
  pushTag({ ...perfect, version: 99 });
  ({ found, d } = decide());
  assert.deepEqual([found.carrier, d.accept], ['branch', true]);
});

test('accept: a root commit, the tested commit itself, a string exitCode or kinds without gate are refused', (t) => {
  const w = world(t);
  const perfect = receiptFor(w.commit, w.tree);
  const decide = () => receiptDecision({ env: ACCEPT, pushedTree: w.tree, localPlatform: 'probeos', ...fetchReceiptFrom(w.m, w.tree, LIMIT) });
  w.pushTo(w.commitTree(w.tree, [], receiptMessage(perfect)), receiptBranchRef(w.tree));
  assert.match(decide().reason, /0 parents/);
  w.pushTo(w.commit, receiptBranchRef(w.tree));
  assert.equal(decide().reason, 'none on origin', 'the tested commit carries no receipt');
  w.pushTo(w.commitTree(w.tree, [w.commit], receiptMessage({ ...perfect, exitCode: '0' })), receiptBranchRef(w.tree));
  assert.match(decide().reason, /does not record a passing gate/);
  w.pushTo(w.commitTree(w.tree, [w.commit], receiptMessage({ ...perfect, kinds: ['web', 'gate:partial'] })), receiptBranchRef(w.tree));
  assert.match(decide().reason, /does not cover the full gate/);
  // A receipt branch on the same tree whose message names a second, invented commit as tested: refused.
  w.pushTo(w.commitTree(w.tree, [w.commit], receiptMessage({ ...perfect, commit: '1'.repeat(40) })), receiptBranchRef(w.tree));
  assert.match(decide().reason, /parent is not the tested commit/);
});

// ---- 3. the prune ---------------------------------------------------------------------------------------------------

/** Old receipts on origin: develop's, staging's and main's trees, and two that may go. */
function pruneWorld(/** @type {import('node:test').TestContext} */ t) {
  const w = world(t);
  const dated = (/** @type {number} */ daysAgo) => ({ GIT_COMMITTER_DATE: `${NOW - daysAgo * DAY} +0000` });
  const side = (/** @type {string} */ name) => {
    writeFileSync(join(w.sDir, `${name}.txt`), `${name}\n`);
    w.must(w.s, ['add', '.']);
    w.must(w.s, ['commit', '-q', '-m', name]);
    return { commit: w.must(w.s, ['rev-parse', 'HEAD']), tree: w.must(w.s, ['rev-parse', 'HEAD^{tree}']) };
  };
  const staging = side('staging');
  w.pushTo(staging.commit, 'refs/heads/staging');
  const main = side('main');
  w.pushTo(main.commit, 'refs/heads/main');
  const gone1 = side('gone-one');
  const gone2 = side('gone-two');
  w.pushTo(gone2.commit, 'refs/heads/claude/side-two');
  const developTree = w.must(w.s, ['rev-parse', `${w.base}^{tree}`]);
  const old = (/** @type {{ commit: string, tree: string }} */ x) => {
    const sha = writeReceiptCommit(w.s, receiptFor(x.commit, x.tree), dated(40)) ?? '';
    w.pushTo(sha, receiptBranchRef(x.tree));
    return sha;
  };
  for (const x of [{ commit: w.base, tree: developTree }, staging, main, gone1, gone2]) old(x);
  return { w, dated, developTree, staging, main, gone1, gone2, old };
}

test('the prune keeps develop, staging and main trees, never touches foreign or odd refs, and deletes only true receipts', (t) => {
  const { w, dated, developTree, staging, main, gone1, gone2 } = pruneWorld(t);
  // Foreign and odd refs, all old-dated and all carrying a receipt message.
  const msg = receiptMessage(receiptFor(gone1.commit, gone1.tree));
  const decoy = w.commitTree(gone1.tree, [gone1.commit], msg, dated(400));
  const odd = [
    'refs/heads/claude/critic-probe-r9',
    `refs/heads/claude/green-tree/${'e'.repeat(40)}/x`,
    'refs/heads/claude/green-tree/abc123',
    `refs/heads/claude/green-tree/${gone1.tree.toUpperCase()}`,
    `refs/heads/claude/green-tree-${gone1.tree}`,
    `refs/heads/feature/refs/heads/claude/green-tree/${gone1.tree}`,
    `refs/tags/green-tree/${gone1.tree}`,
  ];
  for (const ref of odd) w.pushTo(decoy, ref);
  const before = w.runIn(w.origin)(['for-each-ref', '--format=%(refname)']).stdout.trim().split('\n').sort();
  for (const ref of [...odd, receiptBranchRef(gone1.tree)]) assert.ok(before.includes(ref), `on origin before the prune: ${ref}`);
  const pruned = pruneReceipts(w.m, { keepDays: 14, keepTree: null, nowSec: NOW, timeoutMs: 20_000 });
  assert.deepEqual(pruned.removed.sort(), [receiptBranchRef(gone1.tree), receiptBranchRef(gone2.tree)].sort());
  assert.equal(pruned.skipped, null);
  const after = w.runIn(w.origin)(['for-each-ref', '--format=%(refname)']).stdout.trim().split('\n').sort();
  assert.deepEqual(before.filter((r) => !after.includes(r)).sort(), pruned.removed.sort(), 'nothing else went');
  for (const tree of [developTree, staging.tree, main.tree]) assert.equal(w.onOrigin(receiptBranchRef(tree)), true);
  for (const ref of odd) assert.equal(w.onOrigin(ref), true, ref);
  assert.equal(w.onOrigin('refs/heads/claude/side-two'), true, 'the work branch the receipt rested on stays');
});

test('the prune deletes nothing while unsure: ages, tips or tip trees that cannot be read', (t) => {
  const { w } = pruneWorld(t);
  const count = () => listReceipts(w.m, 20_000)?.length;
  const n = count();
  assert.equal(n, 5);
  /** @param {(args: string[]) => boolean} fails @returns {import('../../scripts/lib/receipt-git.mjs').GitRun} */
  const failing = (fails) => (args, opts) => (fails(args) ? { status: 128, stdout: '', stderr: 'fatal: probe' } : w.m(args, opts));
  // The age refs cannot be fetched (mutant M12).
  const ages = pruneReceipts(failing((a) => a[0] === 'fetch' && a.some((x) => x.includes('refs/till/receipt-age/'))), { keepDays: 14, keepTree: null, nowSec: NOW, timeoutMs: 20_000 });
  assert.deepEqual(ages.removed, []);
  assert.equal(count(), n);
  // The tips of develop, staging and main cannot be fetched (mutant M13).
  const tips = pruneReceipts(failing((a) => a[0] === 'fetch' && !a.some((x) => x.includes(':'))), { keepDays: 14, keepTree: null, nowSec: NOW, timeoutMs: 20_000 });
  assert.deepEqual(tips.removed, []);
  assert.match(String(tips.skipped), /could not be fetched/);
  assert.equal(count(), n);
  // A tip's tree cannot be read (mutant M14).
  const trees = pruneReceipts(failing((a) => a[0] === 'rev-parse' && /\^\{tree\}$/.test(a[1] ?? '')), { keepDays: 14, keepTree: null, nowSec: NOW, timeoutMs: 20_000 });
  assert.deepEqual(trees.removed, []);
  assert.match(String(trees.skipped), /could not be read/);
  assert.equal(count(), n);
});

test('the prune delete carries the time limit too (mutant M21)', (t) => {
  const { w } = pruneWorld(t);
  /** @type {Array<{ args: string[], timeout: number | undefined }>} */
  const calls = [];
  /** @type {import('../../scripts/lib/receipt-git.mjs').GitRun} */
  const recording = (args, opts = {}) => {
    calls.push({ args, timeout: opts.timeout });
    return w.m(args, opts);
  };
  const pruned = pruneReceipts(recording, { keepDays: 14, keepTree: null, nowSec: NOW, timeoutMs: 4321 });
  assert.equal(pruned.removed.length, 2);
  const deletes = calls.filter((c) => c.args[0] === 'push');
  assert.equal(deletes.length, 2);
  for (const c of deletes) assert.equal(c.timeout, 4321);
});

test('the prune deletes only the receipt it dated: a receipt refreshed meanwhile stays', (t) => {
  const { w, gone1 } = pruneWorld(t);
  // A second gate:cloud re-tests gone1's tree and pushes a fresh receipt between the listing and the delete.
  const fresh = writeReceiptCommit(w.s, receiptFor(gone1.commit, gone1.tree), { GIT_COMMITTER_DATE: `${NOW} +0000` }) ?? '';
  let raced = false;
  /** @type {import('../../scripts/lib/receipt-git.mjs').GitRun} */
  const racing = (args, opts) => {
    if (!raced && args[0] === 'push' && args.some((a) => a.endsWith(receiptBranchRef(gone1.tree)))) {
      raced = true;
      w.pushTo(fresh, receiptBranchRef(gone1.tree));
    }
    return w.m(args, opts);
  };
  pruneReceipts(racing, { keepDays: 14, keepTree: null, nowSec: NOW, timeoutMs: 20_000 });
  assert.equal(raced, true);
  assert.equal(w.onOrigin(receiptBranchRef(gone1.tree)), true, 'the fresh receipt survived');
});

// ---- 4. a hung origin -----------------------------------------------------------------------------------------------

test('a hung origin: lookup, listing and prune all return within their limits, through a pipe-holding remote helper', (t) => {
  const w = world(t);
  const bin = join(w.dir, 'bin');
  mkdirSync(bin);
  // A remote helper that never answers: git starts it as a child that inherits git's stderr, the hook's pipe.
  writeFileSync(join(bin, 'git-remote-probehang'), '#!/bin/sh\nexec sleep 8\n');
  chmodSync(join(bin, 'git-remote-probehang'), 0o755);
  w.must(w.m, ['remote', 'set-url', 'origin', 'probehang::nowhere']);
  const PATH = `${bin}:${process.env.PATH ?? ''}`;
  // The hook's own runner shape (scripts/pre-push-gate.mjs gitRun): stdout and stderr piped, SIGKILL on the limit.
  /** @type {import('../../scripts/lib/receipt-git.mjs').GitRun} */
  const hookRun = (args, opts = {}) => {
    const r = spawnSync('git', args, {
      cwd: w.mDir,
      env: cleanGitEnv(neutral({ PATH, ...(opts.env ?? {}) })),
      encoding: 'utf8',
      input: opts.input,
      stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      ...(opts.timeout ? { timeout: opts.timeout, killSignal: 'SIGKILL' } : {}),
    });
    return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const ms = 300;
  const timed = (/** @type {() => unknown} */ f) => {
    const t0 = Date.now();
    const value = f();
    return { value, elapsed: Date.now() - t0 };
  };
  for (const branches of [false, true]) {
    const { value, elapsed } = timed(() => fetchReceiptFrom(hookRun, w.tree, { timeoutMs: ms, branches }));
    assert.equal(/** @type {any} */ (value).receipt, null);
    assert.ok(elapsed < 4 * ms + 2500, `lookup (branches ${branches}) took ${elapsed} ms`);
  }
  const listing = timed(() => listReceipts(hookRun, ms));
  assert.equal(listing.value, null);
  assert.ok(listing.elapsed < ms + 2500, `listing took ${listing.elapsed} ms`);
  const pruned = timed(() => pruneReceipts(hookRun, { keepDays: 14, keepTree: null, nowSec: NOW, timeoutMs: ms }));
  assert.match(String(/** @type {any} */ (pruned.value).skipped), /origin could not be asked/);
  assert.ok(pruned.elapsed < ms + 2500, `prune took ${pruned.elapsed} ms`);
});

// ---- 5. settings (D172) and the Studio preflight --------------------------------------------------------------------

test('the Studio preflight setting never drops a test: the Studio stage does not read it, the audit tests stay', () => {
  const studio = readFileSync(new URL('../../scripts/gate-studio.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(studio, /STUDIO_RELATED|studioRelatedEnabled|studioPreflightPlan/);
  const runner = readFileSync(new URL('../../scripts/run-node-tests.mjs', import.meta.url), 'utf8');
  assert.equal((runner.match(/studioRelatedEnabled\(/g) ?? []).length, 1, 'read in one place, the preflight');
  const plan = preflight.studioPreflightPlan(['app/src/x/Y.tsx'], ['src/audit.test.ts'], { related: false });
  assert.deepEqual(plan, { related: [], audit: ['src/audit.test.ts'] });
  for (const v of ['false', 'no', 'nein', '00', ' 0 x', 'disable']) assert.equal(preflight.studioRelatedEnabled({ TILL_GATE_PREFLIGHT_STUDIO_RELATED: v }), true, v);
});

test('an unknown TILL_GATE_PREFLIGHT_STUDIO_RELATED is read as 1 WITH a warning, as D308 follow-up point 9 says', () => {
  const read = /** @type {any} */ (preflight).studioRelatedSetting;
  assert.equal(typeof read, 'function', 'a setting reader that returns { value, warning }');
  const r = read({ TILL_GATE_PREFLIGHT_STUDIO_RELATED: 'nein' });
  assert.equal(r.value, true);
  assert.match(String(r.warning), /TILL_GATE_PREFLIGHT_STUDIO_RELATED/);
});

test('an unknown TILL_GATE_CLOUD_RECEIPT_KEEP_DAYS keeps every receipt (the strict value for a delete)', () => {
  for (const v of ['never', 'off', 'all', '-1']) {
    const r = keepDaysSetting({ TILL_GATE_CLOUD_RECEIPT_KEEP_DAYS: v });
    assert.equal(r.value, 0, v);
    assert.notEqual(r.warning, null, v);
  }
});

test('a branch receipt names its committer as such, not as a tagger', () => {
  const r = receiptFor('c'.repeat(40), 'a'.repeat(40));
  const d = receiptDecision({ env: ACCEPT, pushedTree: r.tree, receipt: r, taggedTree: r.tree, tagger: 'Probe <probe@example.invalid>', carrier: 'branch', branchProblem: null, localPlatform: 'probeos' });
  assert.equal(d.accept, true);
  assert.doesNotMatch(d.text, /tagged by/);
  assert.match(provenance(r, null), /tagged by/, 'the tag wording stays for tags');
});

test('a hostile committer identity can only make a branch receipt unreadable, never read as another receipt', (t) => {
  const w = world(t);
  const r = receiptFor(w.commit, w.tree);
  // parseReceipt reads the whole raw commit, headers included: an identity carrying the header and a brace breaks the
  // read (fail closed: none), it cannot substitute other JSON (INFO I3 in the report).
  const odd = writeReceiptCommit(w.s, r, { GIT_COMMITTER_NAME: 'till gate:cloud {"version":2}', GIT_AUTHOR_NAME: 'till gate receipt v1' }) ?? '';
  assert.equal(parseReceipt(w.must(w.s, ['cat-file', 'commit', odd])), null);
  const plain = writeReceiptCommit(w.s, r, { GIT_COMMITTER_NAME: 'till gate:cloud', GIT_AUTHOR_NAME: 'till gate:cloud' }) ?? '';
  assert.deepEqual(parseReceipt(w.must(w.s, ['cat-file', 'commit', plain])), r);
});
