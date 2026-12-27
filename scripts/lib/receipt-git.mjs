// Cloud gate receipts on origin (D308 and its follow-up of 22.12.2026): the git side, shared by the hook
// (`scripts/pre-push-gate.mjs`), `npm run gate:status` and `npm run gate:cloud`, so the reading the hook trusts is
// the reading the tests exercise. Every git call goes through an injected runner; the rules stay in
// `./cloud-receipt.mjs`. Unit-tested against a real bare origin in `test/scripts/receipt-branch.test.mjs`.

import {
  RECEIPT_BRANCH_PREFIX,
  RECEIPT_PREFIX,
  branchReceiptProblem,
  isSha,
  parseCommitObject,
  parseReceipt,
  parseReceiptListing,
  parseTagger,
  planPrune,
  receiptBranchLocalRef,
  receiptBranchRef,
  receiptCommitArgs,
  receiptRef,
  tagTime,
} from './cloud-receipt.mjs';
import { RED_BRANCH_PREFIX, RED_LOCAL_PREFIX, parseRed, redMessage } from './red-run.mjs';

/**
 * @typedef {(args: string[], opts?: { input?: string, timeout?: number, env?: Record<string, string> }) =>
 *   { status: number | null, stdout: string, stderr: string }} GitRun
 */

/** @param {GitRun} run @param {string[]} args @param {{ input?: string, timeout?: number, env?: Record<string, string> }} [opts] */
function out(run, args, opts) {
  const r = run(args, opts);
  return r.status === 0 ? r.stdout.trim() : null;
}

const NONE = Object.freeze({ receipt: null, taggedTree: null, tagger: null, carrier: /** @type {'tag' | 'branch'} */ ('tag'), branchProblem: null });

/**
 * The receipt origin holds for `tree`: the tag first; when there is no readable tag and `branches` is true, the
 * receipt branch. A lookup that fails or runs out of time reads as "none", so it can only make the hook gate locally.
 * @param {GitRun} run @param {string} tree @param {{ timeoutMs: number, branches: boolean }} options
 * @returns {{ receipt: ReturnType<typeof parseReceipt>, taggedTree: string | null, tagger: string | null,
 *   carrier: 'tag' | 'branch', branchProblem: string | null }}
 */
export function fetchReceiptFrom(run, tree, { timeoutMs, branches }) {
  if (!isSha(tree)) return { ...NONE };
  const tagRef = receiptRef(tree);
  if (out(run, ['ls-remote', 'origin', tagRef], { timeout: timeoutMs }) && out(run, ['fetch', '-q', '--no-tags', 'origin', `+${tagRef}:${tagRef}`], { timeout: timeoutMs }) !== null) {
    const text = out(run, ['cat-file', 'tag', tagRef]);
    const receipt = text ? parseReceipt(text) : null;
    if (receipt) return { receipt, taggedTree: out(run, ['rev-parse', `${tagRef}^{commit}^{tree}`]), tagger: text ? parseTagger(text) : null, carrier: 'tag', branchProblem: null };
  }
  if (!branches) return { ...NONE };
  const remote = receiptBranchRef(tree);
  const local = receiptBranchLocalRef(tree);
  if (!out(run, ['ls-remote', 'origin', remote], { timeout: timeoutMs })) return { ...NONE };
  if (out(run, ['fetch', '-q', '--no-tags', 'origin', `+${remote}:${local}`], { timeout: timeoutMs }) === null) return { ...NONE };
  const text = out(run, ['cat-file', 'commit', local]);
  if (!text) return { ...NONE };
  const receipt = parseReceipt(text);
  const head = parseCommitObject(text);
  const parentTree = head.parents.length === 1 ? out(run, ['rev-parse', `${head.parents[0]}^{tree}`]) : null;
  return {
    receipt,
    taggedTree: head.tree,
    tagger: head.committer,
    carrier: 'branch',
    branchProblem: branchReceiptProblem({ receipt, parents: head.parents, parentTree, pushedTree: tree }),
  };
}

/**
 * Writes the receipt branch commit locally (`git commit-tree`): the tested tree, the tested commit as its one parent,
 * the receipt as its message. `identEnv` names the committer when git has no identity configured.
 * @param {GitRun} run @param {ReturnType<typeof import('./cloud-receipt.mjs').buildReceipt>} receipt
 * @param {Record<string, string>} [identEnv]
 * @returns {string | null} the commit sha
 */
export function writeReceiptCommit(run, receipt, identEnv = {}) {
  const { args, message } = receiptCommitArgs(receipt);
  return out(run, args, { input: message, env: identEnv });
}

/**
 * Pushes a written receipt. Carrier `tag`: the tag only. `branch`: the branch only. `auto`: the tag, and when origin
 * refuses it, the branch, by itself. The branch commit is written only when it is needed (`makeCommit`).
 * @param {GitRun} run
 * @param {{ carrier: 'auto' | 'tag' | 'branch', tree: string, makeCommit: () => string | null }} input
 * @returns {{ pushed: 'tag' | 'branch' | null, ref: string | null, refused: Array<{ ref: string, stderr: string }> }}
 */
export function publishReceipt(run, { carrier, tree, makeCommit }) {
  /** @type {Array<{ ref: string, stderr: string }>} */
  const refused = [];
  if (carrier !== 'branch') {
    const ref = receiptRef(tree);
    const r = run(['push', 'origin', `+${ref}:${ref}`]);
    if (r.status === 0) return { pushed: 'tag', ref, refused };
    refused.push({ ref, stderr: r.stderr.trim() });
    if (carrier === 'tag') return { pushed: null, ref: null, refused };
  }
  const ref = receiptBranchRef(tree);
  const sha = makeCommit();
  if (!sha) {
    refused.push({ ref, stderr: 'the receipt branch commit could not be written (git commit-tree failed)' });
    return { pushed: null, ref: null, refused };
  }
  const r = run(['push', 'origin', `+${sha}:${ref}`]);
  if (r.status === 0) return { pushed: 'branch', ref, refused };
  refused.push({ ref, stderr: r.stderr.trim() });
  return { pushed: null, ref: null, refused };
}

/**
 * Every receipt on origin, tags and branches.
 * @param {GitRun} run @param {number} timeoutMs
 * @returns {ReturnType<typeof parseReceiptListing> | null} null when origin could not be asked
 */
export function listReceipts(run, timeoutMs) {
  const text = out(run, ['ls-remote', 'origin', `${RECEIPT_PREFIX}*`, `${RECEIPT_BRANCH_PREFIX}*`], { timeout: timeoutMs });
  return text === null ? null : parseReceiptListing(text);
}

/**
 * The red results on origin (`claude/gate-night/<tree>`), as `parseReceiptListing` lists receipts.
 * @param {GitRun} run @param {number} timeoutMs
 * @returns {Array<{ sha: string, ref: string, carrier: 'night', tree: string }> | null} null when origin could not be asked
 */
export function listRed(run, timeoutMs) {
  const text = out(run, ['ls-remote', 'origin', `${RED_BRANCH_PREFIX}*`], { timeout: timeoutMs });
  if (text === null) return null;
  return text
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter(([sha = '', ref = '']) => isSha(sha) && ref.startsWith(RED_BRANCH_PREFIX) && isSha(ref.slice(RED_BRANCH_PREFIX.length)))
    .map(([sha, ref]) => ({ sha, ref, carrier: /** @type {const} */ ('night'), tree: ref.slice(RED_BRANCH_PREFIX.length) }));
}

/**
 * Writes a red result and pushes it as the branch of its tree.
 * @param {GitRun} run @param {import('./red-run.mjs').RedResult} result @param {Record<string, string>} [identEnv]
 * @returns {{ ref: string, pushed: boolean, stderr: string }}
 */
export function publishRed(run, result, identEnv = {}) {
  const ref = `${RED_BRANCH_PREFIX}${result.tree}`;
  const sha = out(run, ['commit-tree', result.tree, '-p', result.commit, '-F', '-'], { input: redMessage(result), env: identEnv });
  if (!sha) return { ref, pushed: false, stderr: 'the result commit could not be written (git commit-tree failed)' };
  const r = run(['push', 'origin', `+${sha}:${ref}`]);
  return { ref, pushed: r.status === 0, stderr: r.stderr.trim() };
}

/**
 * The red result origin holds for `tree`, checked like a receipt branch: its commit carries that tree and rests on the
 * tested commit alone.
 * @param {GitRun} run @param {string} tree @param {number} timeoutMs
 * @returns {import('./red-run.mjs').RedResult | null}
 */
export function fetchRed(run, tree, timeoutMs) {
  if (!isSha(tree)) return null;
  const local = `${RED_LOCAL_PREFIX}${tree}`;
  if (out(run, ['fetch', '-q', '--no-tags', 'origin', `+${RED_BRANCH_PREFIX}${tree}:${local}`], { timeout: timeoutMs }) === null) return null;
  const text = out(run, ['cat-file', 'commit', local]);
  const result = text ? parseRed(text) : null;
  if (!text || !result) return null;
  const head = parseCommitObject(text);
  if (result.tree !== tree || head.tree !== tree || head.parents.length !== 1 || head.parents[0] !== result.commit) return null;
  return out(run, ['rev-parse', `${result.commit}^{tree}`]) === tree ? result : null;
}

/**
 * The red run a second run at `commit` may rest on: the one whose tested commit contains the tested commit of every other
 * red run of this history, so no failure a red run saw is dropped (critic r1 of the second run, R1 and R4; r2, S2: the
 * tested commit counts, not a later one that happens to carry the same tree). After a merge there may be none: a branch
 * gated red and a red night on develop beside it. Then the full gate runs.
 * @param {GitRun} run @param {string} commit @param {number} timeoutMs
 * @returns {{ tree: string, red: import('./red-run.mjs').RedResult, reason: null } |
 *   { tree: null, red: null, reason: string, why: 'none' | 'shallow' | 'other' }}
 *   `none`: this history simply holds no red run; `shallow`: this checkout does not reach far enough back to say (r2, S3)
 */
export function redBasis(run, commit, timeoutMs) {
  const no = (/** @type {string} */ reason, /** @type {'none' | 'shallow' | 'other'} */ why = 'other') => ({ tree: null, red: null, reason, why });
  const listing = listRed(run, timeoutMs);
  if (listing === null) return no('origin could not be asked for red runs');
  const log = listing.length === 0 ? '' : out(run, ['log', '--format=%T', commit]);
  if (log === null) return no('the history of this commit could not be read');
  const trees = new Set(log.split('\n'));
  if (listing.some((r) => !trees.has(r.tree)) && out(run, ['rev-parse', '--is-shallow-repository']) === 'true') {
    return no('this checkout is shallow, so a red run further back could go unseen', 'shallow');
  }
  const here = listing.filter((r) => trees.has(r.tree)).map((r) => ({ tree: r.tree, red: fetchRed(run, r.tree, timeoutMs) }));
  if (here.length === 0) return no('no red run in the history of this commit has left a result', 'none');
  const broken = here.find((h) => h.red === null);
  if (broken) return no(`the result of the red run ${broken.tree.slice(0, 10)} could not be read`);
  const reds = here.flatMap((h) => (h.red ? [h.red] : []));
  const within = (/** @type {string} */ older, /** @type {string} */ newer) => older === newer || run(['merge-base', '--is-ancestor', older, newer]).status === 0;
  const last = reds.find((r) => reds.every((other) => within(other.commit, r.commit)));
  return last ? { tree: last.tree, red: last, reason: null } : no('this history holds two red runs, neither of which contains the other');
}

/** The tree `redBasis` names, or null. @param {GitRun} run @param {string} commit @param {number} timeoutMs */
export function newestRedTree(run, commit, timeoutMs) {
  return redBasis(run, commit, timeoutMs).tree;
}

/**
 * Deletes the receipts and red results on origin that `planPrune` names: older than `keepDays`, except those of the trees develop,
 * staging and main point at and of `keepTree` (the receipt just written). Deletes nothing when a protected tip's tree
 * cannot be read, or when origin cannot be asked: a prune that is unsure keeps.
 * @param {GitRun} run
 * @param {{ keepDays: number, keepTree: string | null, nowSec: number, timeoutMs: number }} input
 * @returns {{ removed: string[], kept: number, failed: string[], skipped: string | null }}
 */
export function pruneReceipts(run, { keepDays, keepTree, nowSec, timeoutMs }) {
  const none = (/** @type {string} */ why) => ({ removed: [], kept: 0, failed: [], skipped: why });
  if (keepDays === 0) return none('keep days is 0');
  const receiptsOn = listReceipts(run, timeoutMs);
  const redOn = listRed(run, timeoutMs);
  const listing = receiptsOn === null || redOn === null ? null : [...receiptsOn, ...redOn];
  if (listing === null) return none('origin could not be asked for its receipts');
  if (listing.length === 0) return { removed: [], kept: 0, failed: [], skipped: null };
  const heads = out(run, ['ls-remote', 'origin', 'refs/heads/develop', 'refs/heads/staging', 'refs/heads/main'], { timeout: timeoutMs });
  if (heads === null) return none('origin could not be asked for develop, staging and main');
  const tips = heads.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter((s) => isSha(s ?? ''));
  /** @type {string[]} */
  const keepTrees = keepTree ? [keepTree] : [];
  if (tips.length > 0 && out(run, ['fetch', '-q', '--no-tags', 'origin', ...tips], { timeout: timeoutMs }) === null) {
    return none('the tips of develop, staging and main could not be fetched');
  }
  for (const sha of tips) {
    const tree = out(run, ['rev-parse', `${sha}^{tree}`]);
    if (!tree) return none(`the tree of ${sha.slice(0, 10)} could not be read`);
    keepTrees.push(tree);
  }
  const ageRef = (/** @type {{ carrier: string, tree: string }} */ r) => `refs/till/receipt-age/${r.carrier}/${r.tree}`;
  const fetched = out(run, ['fetch', '-q', '--no-tags', 'origin', ...listing.map((r) => `+${r.ref}:${ageRef(r)}`)], { timeout: timeoutMs });
  const receipts = listing.map((r) => {
    if (fetched === null) return { ref: r.ref, tree: r.tree, at: null };
    const text = out(run, ['cat-file', r.carrier === 'tag' ? 'tag' : 'commit', ageRef(r)]);
    const at = text === null ? null : r.carrier === 'tag' ? tagTime(text) : parseCommitObject(text).at;
    return { ref: r.ref, tree: r.tree, at };
  });
  for (const r of listing) run(['update-ref', '-d', ageRef(r)]);
  const plan = planPrune({ receipts, nowSec, keepDays, keepTrees });
  /** @type {string[]} */
  const removed = [];
  /** @type {string[]} */
  const failed = [];
  const listedSha = new Map(listing.map((r) => [r.ref, r.sha]));
  for (const ref of plan.remove) {
    // A lease on the sha that was dated: a receipt another gate:cloud refreshed meanwhile is not deleted.
    const lease = `--force-with-lease=${ref}:${listedSha.get(ref) ?? ''}`;
    if (run(['push', lease, 'origin', `:${ref}`], { timeout: timeoutMs }).status === 0) removed.push(ref);
    else failed.push(ref);
  }
  return { removed, kept: plan.keep.length, failed, skipped: null };
}
