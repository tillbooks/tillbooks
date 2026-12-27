// The receipt BRANCH (D308 follow-up, 22.12.2026): a cloud session's git proxy refused `refs/till/green-tree/<tree>`
// (HTTP 403) and lets it push `claude/*` branches, so the same receipt may travel as `claude/green-tree/<tree>`.
// The rules (`scripts/lib/cloud-receipt.mjs`) are tested with facts passed in; the git side
// (`scripts/lib/receipt-git.mjs`, the code the hook, gate:status and gate:cloud call) against a REAL bare origin whose
// pre-receive hook refuses `refs/till/*`, the way the cloud proxy did. Plus the Studio preflight setting gate:cloud
// passes. Offline; every sha, name and date is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanGitEnv } from '../lib/git-env.mjs';
import {
  CLOUD_TZ,
  RECEIPT_KEEP_DAYS,
  branchReceiptProblem,
  branchSetting,
  buildReceipt,
  carrierSetting,
  cloudPreflightEnv,
  keepDaysSetting,
  parseCommitObject,
  parseReceipt,
  parseReceiptListing,
  planPrune,
  receiptBranchLocalRef,
  receiptBranchRef,
  receiptDecision,
  receiptMessage,
  receiptRef,
  receiptTagText,
  tagTime,
} from '../../scripts/lib/cloud-receipt.mjs';
import { fetchReceiptFrom, listReceipts, publishReceipt, pruneReceipts, writeReceiptCommit } from '../../scripts/lib/receipt-git.mjs';
import { STUDIO_RELATED_SETTING, studioPreflightPlan, studioRelatedEnabled } from '../../scripts/lib/gate-preflight.mjs';

const TREE = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const COMMIT = 'c'.repeat(40);
const DAY = 86_400;

/** @param {Partial<Parameters<typeof buildReceipt>[0]>} [over] */
function receipt(over = {}) {
  return buildReceipt({
    commit: COMMIT,
    tree: TREE,
    kinds: ['gate', 'web'],
    node: 'v22.23.5',
    host: { platform: 'probeos', cpus: 4 },
    settings: { TZ: CLOUD_TZ },
    startedAt: '2026-12-22T08:00:00.000Z',
    finishedAt: '2026-12-22T09:14:00.000Z',
    durationSec: 4440,
    counts: { node: { tests: 10, pass: 10 }, nodeRuns: 1, studio: null },
    ...over,
  });
}

// ---- the rules ------------------------------------------------------------------------------------------------------

test('the receipt branch is claude/green-tree/<tree> on origin and refs/till/green-branch/<tree> here; never from a short id', () => {
  assert.equal(receiptBranchRef(TREE), `refs/heads/claude/green-tree/${TREE}`);
  assert.equal(receiptBranchLocalRef(TREE), `refs/till/green-branch/${TREE}`);
  for (const bad of ['', 'abc', TREE.slice(1), `${TREE}/x`]) {
    assert.throws(() => receiptBranchRef(bad));
    assert.throws(() => receiptBranchLocalRef(bad));
  }
});

test('the carrier defaults to auto (tag, then branch); an unknown value fails closed to tag, the first build', () => {
  assert.deepEqual(carrierSetting({}), { value: 'auto', warning: null });
  for (const v of ['auto', 'tag', 'branch']) assert.equal(carrierSetting({ TILL_GATE_CLOUD_RECEIPT_CARRIER: v }).value, v);
  const odd = carrierSetting({ TILL_GATE_CLOUD_RECEIPT_CARRIER: 'both' });
  assert.equal(odd.value, 'tag');
  assert.match(String(odd.warning), /TILL_GATE_CLOUD_RECEIPT_CARRIER="both" is not one of/);
});

test('a receipt branch counts for develop by default (D322), for staging and main only on an explicit accept; unknown fails closed', () => {
  assert.deepEqual(branchSetting({}), { value: 'accept', warning: null });
  assert.deepEqual(branchSetting({}, true), { value: 'ignore', warning: null });
  assert.equal(branchSetting({ TILL_GATE_CLOUD_RECEIPT_BRANCH: 'accept' }, true).value, 'accept');
  for (const v of ['accept', 'on', '1']) assert.equal(branchSetting({ TILL_GATE_CLOUD_RECEIPT_BRANCH: v }).value, 'accept');
  for (const v of ['ignore', 'off', '0']) assert.equal(branchSetting({ TILL_GATE_CLOUD_RECEIPT_BRANCH: v }).value, 'ignore');
  assert.equal(branchSetting({ TILL_GATE_CLOUD_RECEIPT_BRANCH: 'yes please' }).value, 'ignore');
});

test('old receipts are kept 14 days by default; 0 keeps all; a value that is not a whole number keeps all (0), with a warning', () => {
  assert.deepEqual(keepDaysSetting({}), { value: RECEIPT_KEEP_DAYS, warning: null });
  assert.equal(RECEIPT_KEEP_DAYS, 14);
  assert.equal(keepDaysSetting({ TILL_GATE_CLOUD_RECEIPT_KEEP_DAYS: '0' }).value, 0);
  assert.equal(keepDaysSetting({ TILL_GATE_CLOUD_RECEIPT_KEEP_DAYS: '30' }).value, 30);
  for (const bad of ['-1', '1.5', 'soon']) {
    const r = keepDaysSetting({ TILL_GATE_CLOUD_RECEIPT_KEEP_DAYS: bad });
    assert.equal(r.value, 0, bad);
    assert.match(String(r.warning), /not a whole number of days/);
  }
});

test('a raw commit reads as its tree, its parents and its committer with the time', () => {
  const text = `tree ${TREE}\nparent ${COMMIT}\nparent ${OTHER}\nauthor A <a@x.invalid> 1766390000 +0100\ncommitter B <b@x.invalid> 1766391000 +0100\n\nbody\nparent ${TREE}\n`;
  assert.deepEqual(parseCommitObject(text), { tree: TREE, parents: [COMMIT, OTHER], committer: 'B <b@x.invalid>', at: 1766391000 });
  assert.equal(tagTime(`object ${COMMIT}\ntype commit\ntag x\ntagger T <t@x.invalid> 1766000000 +0000\n\nm`), 1766000000);
  assert.equal(tagTime('no tagger'), null);
});

test('the listing keeps tag and branch receipts of full trees, and skips peeled lines and foreign refs', () => {
  const sha = 'd'.repeat(40);
  const listing = parseReceiptListing(
    [
      `${sha}\trefs/till/green-tree/${TREE}`,
      `${sha}\trefs/till/green-tree/${TREE}^{}`,
      `${sha}\trefs/heads/claude/green-tree/${OTHER}`,
      `${sha}\trefs/heads/claude/green-tree/abc`,
      `${sha}\trefs/heads/claude/critic-cockpit-r1`,
      `${sha}\trefs/till/develop-green`,
      'garbage',
    ].join('\n'),
  );
  assert.deepEqual(listing, [
    { sha, ref: `refs/till/green-tree/${TREE}`, carrier: 'tag', tree: TREE },
    { sha, ref: `refs/heads/claude/green-tree/${OTHER}`, carrier: 'branch', tree: OTHER },
  ]);
});

test('the prune deletes what is older than the keep days, never a protected tree, never an undated receipt; 0 keeps all', () => {
  const now = 1_766_400_000;
  const receipts = [
    { ref: 'old', tree: TREE, at: now - 15 * DAY },
    { ref: 'old-but-develop', tree: OTHER, at: now - 40 * DAY },
    { ref: 'young', tree: COMMIT, at: now - 13 * DAY },
    { ref: 'undated', tree: 'e'.repeat(40), at: null },
  ];
  assert.deepEqual(planPrune({ receipts, nowSec: now, keepDays: 14, keepTrees: [OTHER] }), { remove: ['old'], keep: ['old-but-develop', 'young', 'undated'] });
  assert.deepEqual(planPrune({ receipts, nowSec: now, keepDays: 0, keepTrees: [] }).remove, []);
});

test('a branch receipt needs exactly one parent, the tested commit, carrying the pushed tree', () => {
  const r = receipt();
  assert.equal(branchReceiptProblem({ receipt: r, parents: [COMMIT], parentTree: TREE, pushedTree: TREE }), null);
  assert.match(String(branchReceiptProblem({ receipt: r, parents: [], parentTree: null, pushedTree: TREE })), /0 parents/);
  assert.match(String(branchReceiptProblem({ receipt: r, parents: [COMMIT, OTHER], parentTree: TREE, pushedTree: TREE })), /2 parents/);
  assert.match(String(branchReceiptProblem({ receipt: r, parents: [OTHER], parentTree: TREE, pushedTree: TREE })), /parent is not the tested commit/);
  assert.match(String(branchReceiptProblem({ receipt: r, parents: [COMMIT], parentTree: OTHER, pushedTree: TREE })), /does not carry this tree/);
});

test('the decision reads a branch receipt with the tag\'s checks plus its own, and says it came by branch', () => {
  const ACCEPT = { TILL_GATE_CLOUD_RECEIPT_BRANCH: 'accept' };
  const base = { env: ACCEPT, pushedTree: TREE, receipt: receipt(), taggedTree: TREE, localPlatform: 'probeos', carrier: /** @type {const} */ ('branch') };
  // Turned off, or for a promotion without an explicit accept, a perfect receipt branch is never used.
  const promo = receiptDecision({ ...base, env: { TILL_GATE_CLOUD_RECEIPT_PROMOTION: 'accept' }, promotion: true, branchProblem: null });
  assert.equal(promo.accept, false);
  const off = receiptDecision({ ...base, env: { TILL_GATE_CLOUD_RECEIPT_BRANCH: 'ignore' }, branchProblem: null });
  assert.equal(off.accept, false);
  assert.match(off.reason, /TILL_GATE_CLOUD_RECEIPT_BRANCH=ignore takes tags only/);
  const yes = receiptDecision({ ...base, branchProblem: null });
  assert.equal(yes.accept, true, yes.reason);
  assert.match(yes.line, /carried by the branch claude\/green-tree\/a{40}/);
  assert.equal(receiptDecision({ ...base, branchProblem: 'the parent is wrong' }).reason, 'the parent is wrong');
  assert.equal(receiptDecision({ ...base, env: { TILL_GATE_CLOUD_RECEIPT_BRANCH: 'ignore' }, branchProblem: null }).accept, false);
  assert.equal(receiptDecision({ ...base, taggedTree: OTHER, branchProblem: null }).accept, false, 'the branch commit must carry the tree');
  assert.equal(receiptDecision({ ...base, receipt: receipt({ tree: OTHER }), branchProblem: null }).accept, false, 'the receipt must name the tree');
  assert.equal(receiptDecision({ ...base, receipt: receipt({ kinds: ['web'] }), branchProblem: null }).accept, false, 'the full gate must be covered');
  // A tag decision is untouched: no branch words, and a branchProblem is never read for it.
  const tag = receiptDecision({ ...base, carrier: 'tag', branchProblem: 'ignored for a tag' });
  assert.equal(tag.accept, true);
  assert.doesNotMatch(tag.line, /branch/);
});

test('the related Studio preflight is a setting: on by default, 0 or off skips it, anything else runs it; the audit stays', () => {
  assert.equal(STUDIO_RELATED_SETTING, 'TILL_GATE_PREFLIGHT_STUDIO_RELATED');
  assert.equal(studioRelatedEnabled({}), true);
  for (const v of ['0', 'off', ' OFF ']) assert.equal(studioRelatedEnabled({ TILL_GATE_PREFLIGHT_STUDIO_RELATED: v }), false, v);
  for (const v of ['1', 'on', 'skip', 'nein']) assert.equal(studioRelatedEnabled({ TILL_GATE_PREFLIGHT_STUDIO_RELATED: v }), true, v);
  const changed = ['app/src/a/B.tsx', 'src/core/x.ts'];
  assert.deepEqual(studioPreflightPlan(changed, ['src/q.test.ts']), { related: ['src/a/B.tsx'], audit: ['src/q.test.ts'] });
  assert.deepEqual(studioPreflightPlan(changed, ['src/q.test.ts'], { related: false }), { related: [], audit: ['src/q.test.ts'] });
  const runner = readFileSync(new URL('../../scripts/run-node-tests.mjs', import.meta.url), 'utf8');
  assert.match(runner, /studioPreflightPlan\(base \? changedSince\(git, base\) : \[\], studioAuditFiles\('app'\), \{ related: withRelated \}\)/);
});

test('gate:cloud skips the related Studio preflight unless the caller set it, and records the value in the receipt', () => {
  assert.deepEqual(cloudPreflightEnv({}), { TILL_GATE_PREFLIGHT_STUDIO_RELATED: '0' });
  assert.deepEqual(cloudPreflightEnv({ TILL_GATE_PREFLIGHT_STUDIO_RELATED: '1' }), { TILL_GATE_PREFLIGHT_STUDIO_RELATED: '1' });
  const src = readFileSync(new URL('../../scripts/gate-cloud.mjs', import.meta.url), 'utf8');
  assert.match(src, /TILL_IN_GATE: '1',\n    \.\.\.cloudPreflightEnv\(process\.env\),/);
  assert.match(src, /TILL_GATE_PREFLIGHT_STUDIO_RELATED: extra\.TILL_GATE_PREFLIGHT_STUDIO_RELATED,/);
});

// ---- the git side, against a real bare origin ------------------------------------------------------------------------

const IDS = { GIT_AUTHOR_NAME: 'Probe', GIT_AUTHOR_EMAIL: 'probe@example.invalid', GIT_COMMITTER_NAME: 'Probe', GIT_COMMITTER_EMAIL: 'probe@example.invalid' };

/**
 * A bare origin (optionally refusing `refs/till/*` in pre-receive, like the cloud proxy), a session clone with one
 * pushed commit on develop, and a second clone, the machine whose hook reads the receipt.
 * @param {import('node:test').TestContext} t @param {{ refuseTill?: boolean }} [opts]
 */
function world(t, { refuseTill = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'till-receipt-branch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = join(dir, 'origin.git');
  /** @param {string} cwd @returns {import('../../scripts/lib/receipt-git.mjs').GitRun} */
  const runIn = (cwd) => (args, opts = {}) => {
    const r = spawnSync('git', args, { cwd, input: opts.input, encoding: 'utf8', env: cleanGitEnv({ ...IDS, ...(opts.env ?? {}) }), timeout: opts.timeout });
    return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const must = (/** @type {ReturnType<typeof runIn>} */ run, /** @type {string[]} */ args) => {
    const r = run(args);
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  must(runIn(dir), ['init', '-q', '--bare', origin]);
  if (refuseTill) {
    const hook = join(origin, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/till/*) echo "error: 403 refs/till is not allowed here" >&2; exit 1;; esac; done\nexit 0\n');
    chmodSync(hook, 0o755);
  }
  const session = join(dir, 'session');
  must(runIn(dir), ['clone', '-q', origin, session]);
  const s = runIn(session);
  writeFileSync(join(session, 'a.txt'), 'Kassenbuch Probe\n');
  must(s, ['add', 'a.txt']);
  must(s, ['commit', '-q', '-m', 'one']);
  must(s, ['push', '-q', 'origin', 'HEAD:refs/heads/develop']);
  const commit = must(s, ['rev-parse', 'HEAD']);
  const tree = must(s, ['rev-parse', 'HEAD^{tree}']);
  const machine = join(dir, 'machine');
  must(runIn(dir), ['clone', '-q', origin, machine]);
  return { dir, origin, s, m: runIn(machine), o: runIn(origin), must, commit, tree, runIn };
}

/** A local tag receipt in the session clone, as gate:cloud writes it before the push. */
const writeTag = (w, r) => {
  const made = w.s(['mktag'], { input: receiptTagText({ commit: r.commit, ident: 'Probe <probe@example.invalid> 1766390000 +0000', receipt: r }) });
  assert.equal(made.status, 0, made.stderr);
  w.must(w.s, ['update-ref', receiptRef(r.tree), made.stdout.trim()]);
};
const onOrigin = (w, ref) => w.o(['rev-parse', '--verify', '-q', ref]).status === 0;
const TIMEOUT = { timeoutMs: 20_000, branches: true };
const OPT_IN = { TILL_GATE_CLOUD_RECEIPT_BRANCH: 'accept' };

test('refused tag, auto carrier: the same receipt goes out as the branch by itself, and the other machine accepts it', (t) => {
  const w = world(t);
  const r = receipt({ commit: w.commit, tree: w.tree });
  writeTag(w, r);
  const published = publishReceipt(w.s, { carrier: 'auto', tree: w.tree, makeCommit: () => writeReceiptCommit(w.s, r) });
  assert.equal(published.pushed, 'branch');
  assert.equal(published.ref, receiptBranchRef(w.tree));
  assert.equal(published.refused.length, 1);
  assert.match(published.refused[0].stderr, /403/);
  assert.equal(onOrigin(w, receiptRef(w.tree)), false, 'the tag never reached origin');
  assert.equal(onOrigin(w, receiptBranchRef(w.tree)), true);
  const found = fetchReceiptFrom(w.m, w.tree, TIMEOUT);
  assert.equal(found.carrier, 'branch');
  assert.deepEqual(found.receipt, r);
  assert.equal(found.taggedTree, w.tree);
  assert.equal(found.branchProblem, null);
  assert.equal(found.tagger, 'Probe <probe@example.invalid>');
  assert.equal(receiptDecision({ env: { TILL_GATE_CLOUD_RECEIPT_BRANCH: 'ignore' }, pushedTree: w.tree, localPlatform: 'probeos', ...found }).accept, false, 'turned off');
  const decision = receiptDecision({ env: OPT_IN, pushedTree: w.tree, localPlatform: 'probeos', ...found });
  assert.equal(decision.accept, true, decision.reason);
  // The machine keeps its copy outside refs/heads, so it never pushes it back or checks it out by accident.
  assert.equal(w.m(['rev-parse', '--verify', '-q', receiptBranchLocalRef(w.tree)]).status, 0);
  assert.equal(w.m(['rev-parse', '--verify', '-q', `refs/heads/claude/green-tree/${w.tree}`]).status, 1);
});

test('carrier tag keeps the first build: a refused tag pushes nothing else; an accepted tag needs no branch', (t) => {
  const w = world(t);
  const r = receipt({ commit: w.commit, tree: w.tree });
  writeTag(w, r);
  let made = 0;
  const refused = publishReceipt(w.s, { carrier: 'tag', tree: w.tree, makeCommit: () => ((made += 1), writeReceiptCommit(w.s, r)) });
  assert.deepEqual([refused.pushed, made, onOrigin(w, receiptBranchRef(w.tree))], [null, 0, false]);

  const open = world(t, { refuseTill: false });
  const r2 = receipt({ commit: open.commit, tree: open.tree });
  writeTag(open, r2);
  const ok = publishReceipt(open.s, { carrier: 'auto', tree: open.tree, makeCommit: () => ((made += 1), writeReceiptCommit(open.s, r2)) });
  assert.deepEqual([ok.pushed, made, onOrigin(open, receiptBranchRef(open.tree))], ['tag', 0, false], 'no branch is written when the tag went out');
  const found = fetchReceiptFrom(open.m, open.tree, TIMEOUT);
  assert.equal(found.carrier, 'tag');
  assert.equal(receiptDecision({ env: {}, pushedTree: open.tree, localPlatform: 'probeos', ...found }).accept, true);
});

test('carrier branch skips the tag; TILL_GATE_CLOUD_RECEIPT_BRANCH=ignore on the reading machine finds nothing', (t) => {
  const w = world(t);
  const r = receipt({ commit: w.commit, tree: w.tree });
  const published = publishReceipt(w.s, { carrier: 'branch', tree: w.tree, makeCommit: () => writeReceiptCommit(w.s, r) });
  assert.deepEqual([published.pushed, published.refused], ['branch', []]);
  const none = fetchReceiptFrom(w.m, w.tree, { timeoutMs: 20_000, branches: false });
  assert.equal(none.receipt, null);
  assert.equal(receiptDecision({ env: {}, pushedTree: w.tree, localPlatform: 'probeos', ...none }).reason, 'none on origin');
});

test('forged receipt branches are refused: another tree, another parent, two parents, a receipt for another tree', (t) => {
  const w = world(t, { refuseTill: false });
  const r = receipt({ commit: w.commit, tree: w.tree });
  const push = (/** @type {string} */ sha) => w.must(w.s, ['push', '-q', 'origin', `+${sha}:${receiptBranchRef(w.tree)}`]);
  const commitTree = (/** @type {string} */ tree, /** @type {string[]} */ parents, /** @type {string} */ message) => {
    const made = w.s(['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-F', '-'], { input: message });
    assert.equal(made.status, 0, made.stderr);
    return made.stdout.trim();
  };
  const decide = () => {
    const found = fetchReceiptFrom(w.m, w.tree, TIMEOUT);
    return receiptDecision({ env: OPT_IN, pushedTree: w.tree, localPlatform: 'probeos', ...found });
  };
  // 1. The branch commit carries another tree (a file added), the receipt still names the pushed one.
  writeFileSync(join(w.dir, 'session', 'b.txt'), 'untested\n');
  w.must(w.s, ['add', 'b.txt']);
  const otherTree = w.must(w.s, ['write-tree']);
  push(commitTree(otherTree, [w.commit], receiptMessage(r)));
  assert.match(decide().reason, /does not carry this tree/);
  // 2. The right tree, but the parent is another commit with the same tree (not the tested commit).
  const twin = commitTree(w.tree, [], 'a twin of the tested commit');
  push(commitTree(w.tree, [twin], receiptMessage(r)));
  assert.match(decide().reason, /parent is not the tested commit/);
  // 3. Two parents.
  push(commitTree(w.tree, [w.commit, twin], receiptMessage(r)));
  assert.match(decide().reason, /2 parents/);
  // 4. A receipt for another tree under this tree's branch name.
  push(commitTree(w.tree, [w.commit], receiptMessage(receipt({ commit: w.commit, tree: OTHER }))));
  assert.match(decide().reason, /the receipt names tree b{10}/);
  // 5. A red run: exitCode is not 0.
  push(commitTree(w.tree, [w.commit], receiptMessage({ ...r, exitCode: 1 })));
  assert.match(decide().reason, /does not record a passing gate/);
  // And the honest one is accepted, so the five refusals above are the checks, not a broken read.
  push(commitTree(w.tree, [w.commit], receiptMessage(r)));
  assert.equal(decide().accept, true);
  assert.deepEqual(parseReceipt(w.must(w.m, ['cat-file', 'commit', receiptBranchLocalRef(w.tree)])), r);
});

test('every call that reaches origin carries the time limit, so a slow origin can only mean "no receipt"', (t) => {
  const w = world(t, { refuseTill: false });
  const r = receipt({ commit: w.commit, tree: w.tree });
  publishReceipt(w.s, { carrier: 'branch', tree: w.tree, makeCommit: () => writeReceiptCommit(w.s, r) });
  /** @type {Array<{ args: string[], timeout: number | undefined }>} */
  const calls = [];
  /** @type {import('../../scripts/lib/receipt-git.mjs').GitRun} */
  const recording = (args, opts = {}) => {
    calls.push({ args, timeout: opts.timeout });
    return w.m(args, opts);
  };
  assert.equal(fetchReceiptFrom(recording, w.tree, { timeoutMs: 1234, branches: true }).carrier, 'branch');
  pruneReceipts(recording, { keepDays: 14, keepTree: null, nowSec: Math.floor(Date.now() / 1000), timeoutMs: 1234 });
  const remote = calls.filter((c) => ['ls-remote', 'fetch', 'push'].includes(c.args[0]));
  assert.ok(remote.length >= 6, `${remote.length} origin calls`);
  for (const c of remote) assert.equal(c.timeout, 1234, `git ${c.args.join(' ')}`);
  // A lookup that times out reads as none.
  const dead = /** @type {import('../../scripts/lib/receipt-git.mjs').GitRun} */ ((args, opts) => (['ls-remote', 'fetch'].includes(args[0]) ? { status: null, stdout: '', stderr: 'timed out' } : w.m(args, opts)));
  assert.equal(fetchReceiptFrom(dead, w.tree, TIMEOUT).receipt, null);
});

test('the prune deletes old tag and branch receipts on origin, keeps develop\'s tree, the young and the one just written', (t) => {
  const w = world(t, { refuseTill: false });
  const now = 1_766_400_000;
  const dated = (/** @type {number} */ daysAgo) => ({ GIT_COMMITTER_DATE: `${now - daysAgo * DAY} +0000` });
  // develop's own tree: an old receipt that must stay.
  const kept = receipt({ commit: w.commit, tree: w.tree });
  w.must(w.s, ['push', '-q', 'origin', `+${writeReceiptCommit(w.s, kept, dated(40))}:${receiptBranchRef(w.tree)}`]);
  // Three more trees on side commits: old branch, young branch, old tag, plus "the one just written" (old by date).
  const side = (/** @type {string} */ name) => {
    writeFileSync(join(w.dir, 'session', `${name}.txt`), `${name}\n`);
    w.must(w.s, ['add', `${name}.txt`]);
    w.must(w.s, ['commit', '-q', '-m', name]);
    w.must(w.s, ['push', '-q', 'origin', `HEAD:refs/heads/side-${name}`]);
    return { commit: w.must(w.s, ['rev-parse', 'HEAD']), tree: w.must(w.s, ['rev-parse', 'HEAD^{tree}']) };
  };
  const oldB = side('old');
  const youngB = side('young');
  const oldT = side('oldtag');
  const justNow = side('justnow');
  w.must(w.s, ['push', '-q', 'origin', `+${writeReceiptCommit(w.s, receipt(oldB), dated(15))}:${receiptBranchRef(oldB.tree)}`]);
  w.must(w.s, ['push', '-q', 'origin', `+${writeReceiptCommit(w.s, receipt(youngB), dated(13))}:${receiptBranchRef(youngB.tree)}`]);
  w.must(w.s, ['push', '-q', 'origin', `+${writeReceiptCommit(w.s, receipt(justNow), dated(99))}:${receiptBranchRef(justNow.tree)}`]);
  const tagText = receiptTagText({ commit: oldT.commit, ident: `Probe <probe@example.invalid> ${now - 20 * DAY} +0000`, receipt: receipt(oldT) });
  const tag = w.s(['mktag'], { input: tagText });
  w.must(w.s, ['update-ref', receiptRef(oldT.tree), tag.stdout.trim()]);
  w.must(w.s, ['push', '-q', 'origin', `+${receiptRef(oldT.tree)}:${receiptRef(oldT.tree)}`]);
  assert.equal(listReceipts(w.m, 20_000)?.length, 5);

  // Unsure: origin's heads cannot be read, so nothing goes.
  const blind = /** @type {import('../../scripts/lib/receipt-git.mjs').GitRun} */ ((args, opts) => (args[0] === 'ls-remote' && args.includes('refs/heads/develop') ? { status: 128, stdout: '', stderr: 'no' } : w.m(args, opts)));
  assert.match(String(pruneReceipts(blind, { keepDays: 14, keepTree: null, nowSec: now, timeoutMs: 20_000 }).skipped), /develop, staging and main/);
  assert.equal(pruneReceipts(w.m, { keepDays: 0, keepTree: null, nowSec: now, timeoutMs: 20_000 }).removed.length, 0);
  assert.equal(listReceipts(w.m, 20_000)?.length, 5);

  const pruned = pruneReceipts(w.m, { keepDays: 14, keepTree: justNow.tree, nowSec: now, timeoutMs: 20_000 });
  assert.deepEqual(pruned.removed.sort(), [receiptBranchRef(oldB.tree), receiptRef(oldT.tree)].sort());
  assert.deepEqual([pruned.kept, pruned.failed, pruned.skipped], [3, [], null]);
  const left = (listReceipts(w.m, 20_000) ?? []).map((r) => r.tree).sort();
  assert.deepEqual(left, [w.tree, youngB.tree, justNow.tree].sort());
  // The prune left no helper refs behind on the machine.
  assert.equal(w.m(['for-each-ref', 'refs/till/receipt-age/']).stdout.trim(), '');
});

test('the hook and gate:status read through receipt-git.mjs; gate:cloud falls back and prunes only after a green, pushed receipt', () => {
  const hook = readFileSync(new URL('../../scripts/pre-push-gate.mjs', import.meta.url), 'utf8');
  assert.match(hook, /return fetchReceiptFrom\(gitRun, tree, \{ timeoutMs: receiptTimeoutMs\(process\.env\)\.value, branches: branchSetting\(process\.env, promotion\)\.value === 'accept' \}\);/);
  assert.match(hook, /cloud receipts on origin: \$\{all\.length\} \(\$\{tags\} tag/, 'gate:status counts the receipts by carrier');
  assert.match(hook, /carried by \$\{found\.carrier === 'branch'/, "gate:status says how the tip's receipt came");
  assert.doesNotMatch(hook, /function tryGitTimed/, 'one lookup path, not two');
  const src = readFileSync(new URL('../../scripts/gate-cloud.mjs', import.meta.url), 'utf8');
  const at = (/** @type {string} */ s) => {
    const i = src.indexOf(s);
    assert.ok(i >= 0, s);
    return i;
  };
  assert.ok(at('countsBackstop(counts, logText)') < at('publishReceipt(gitRun'), 'no receipt goes out before the backstop');
  assert.ok(at("if (!ok) return refuse(`the gate failed") < at('publishReceipt(gitRun'), 'never after a red gate');
  assert.ok(at('publishReceipt(gitRun') < at('pruneReceipts(gitRun'), 'the prune runs after the push');
  assert.ok(at('if (published.pushed === null) {') < at('pruneReceipts(gitRun'), 'and only when something was pushed');
  assert.match(src, /publishReceipt\(gitRun, \{ carrier: carrier\.value, tree, makeCommit: \(\) => writeReceiptCommit\(gitRun, receipt, identEnv\) \}\)/);
  assert.doesNotMatch(src, /spawnSync\('git', \['push'/, 'every push goes through receipt-git.mjs');
});
