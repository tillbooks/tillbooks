/**
 * A24 US-A24.84 (SR-B): a refusal inside a composite posting verb is never stored.
 *
 * The walk runs over every write verb whose conformance scenario posts (`composite-retry-inputs.mjs`), each in a
 * fresh world:
 *
 *   (a) the period lock. Lock the months the verb posts into, call: the verb's own refusal code. A whole-database
 *       snapshot shows none of the call's writes. Unlock, retry with the SAME key: it posts. A refusal kept as the
 *       key's answer replays the stale code here (the defect on `book_cash_entry`, red on develop at `b7bbfc37f`).
 *   (b) a posting rule. A stand-in for a §2c rule, registered as a posting guard, THROWS `PostingRuleAbort`. Every
 *       verb answers the rule's code (the imports too: the abort stops them whole), writes nothing, and the retry
 *       with the same key posts once the rule is quiet. A composite or `postEntryInternalChecked` that caught the
 *       abort and returned it, or a registry without its catch (`unexpected_error`), fails here.
 *
 * Completeness comes from the code, not from a grep: after the walk every engine-internal posting scope
 * (`K1_INTERNAL_POST_SCOPES`, `YEAR_CLOSE_POST_SCOPE`) must appear in the `idempotency` table of some walked world,
 * so a new composite with a scope is caught the day it lands. The tests assert codes, never row counts.
 *
 * Three shapes are read by what they are, each from the code or from a closed list the tests below hold true:
 *   - a DISPATCHER (`ActionDef.dispatches`, e.g. `book_bank_lines`) holds no memo of its own and runs every item as
 *     its own call under `<key>:<item>`: it answers ok listing each item. It passes when EVERY item carries the
 *     refusal code, nothing is written, and the retry with the SAME key books every item;
 *   - a verb that saves only drafts posts nothing and is not walked (`NO_POSTING`, with its reason);
 *   - a verb that creates the book it posts into cannot be locked before the call (`CREATES_ITS_BOOK`): the rule
 *     walk covers it, the lock walk names it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { registerPostingGuard } from '../../dist/core/ledger/postingGuards.js';
// A namespace import, so a build without `PostingRuleAbort` (develop before SR-B) still loads: the lock walk then
// runs and names its verbs, and the rule walk fails on the missing class instead of the file failing to load.
import * as ledger from '../../dist/core/ledger/postEntry.js';
import { err } from '../../dist/core/result.js';
import { getAction } from '../../dist/api/registry.js';
import {
  BOOKED_BY_STEP,
  CREATES_ITS_BOOK,
  INTERNAL_POST_SCOPES,
  LOCK_ANSWERS,
  NO_POSTING,
  MEMO_TABLES,
  PER_ROW_REPORTERS,
  PER_ROW_WRITES,
  bookExists,
  changedTables,
  draftOnlyVerbs,
  entriesSince,
  lock,
  maxEntryRowid,
  postingVerbs,
  recordedScopes,
  snapshotByTable,
  stepInput,
  unlock,
  world,
} from './composite-retry-inputs.mjs';

/** The codes a verb may answer when the month it posts into is locked: the lock itself, as the verb names it. */
const LOCK_CODES = new Set(['period_locked']);

const RULE_CODE = 'sr_b_test_rule';
let ruleArmed = false;
const { PostingRuleAbort } = ledger;
registerPostingGuard('sr-b-test-rule', () => {
  if (ruleArmed) throw new PostingRuleAbort(err(RULE_CODE, { rule: 'the SR-B walk stand-in' }));
  return undefined;
});

const reached = new Set();

/** A dispatcher's answer: its items, each `{ ok, result }` or `{ ok: false, refusal }`, or undefined. */
const itemsOf = (answer) => (answer && Array.isArray(answer.items) && answer.items.length > 0 ? answer.items : undefined);

/** One walk step: arrange the refusal, call, check nothing was written, lift it, retry with the same key. */
function walkOne(verb, locks, mode, posts) {
  const w = world(verb);
  const problems = [];
  try {
    if (mode === 'lock') {
      const unborn = locks.filter((l) => !bookExists(w.db, l.workspaceId));
      if (unborn.length > 0) {
        // The verb posts into a book it creates: no lock can be arranged before the call (the rule walk covers it).
        if (verb in CREATES_ITS_BOOK) return problems;
        problems.push(`${verb} (lock): posts into ${unborn.map((l) => l.workspaceId).join(', ')}, a book the fresh world lacks, and is not in CREATES_ITS_BOOK`);
        return problems;
      }
    }
    const own = mode === 'lock' ? LOCK_ANSWERS[verb] : undefined;
    const code = own !== undefined ? own.code : mode === 'lock' ? [...LOCK_CODES].join('|') : RULE_CODE;
    const isCode = (c) => (own !== undefined ? c === own.code : mode === 'lock' ? LOCK_CODES.has(c) : c === RULE_CODE);
    const dispatcher = getAction(verb).dispatches === true;
    const saved = mode === 'lock' ? lock(w.db, locks) : [];
    if (mode === 'rule') ruleArmed = true;
    const before = snapshotByTable(w.db);
    let first;
    try {
      first = w.run();
    } finally {
      ruleArmed = false;
    }
    const wrote = changedTables(before, snapshotByTable(w.db));
    if (mode === 'lock') unlock(w.db, locks, saved);

    const perRow = mode === 'lock' && verb in PER_ROW_REPORTERS;
    if (perRow) {
      if (first.ok !== true || !JSON.stringify(first).includes('period_locked')) {
        problems.push(`${verb} (lock): a per-row reporter must answer ok naming period_locked per row, got ${JSON.stringify(first).slice(0, 300)}`);
      }
    } else if (dispatcher) {
      // Every item is its own call and must carry the refusal's code; one booked item is a refusal that leaked.
      const items = itemsOf(first);
      if (first.ok !== true || items === undefined) {
        problems.push(`${verb} (${mode}): a dispatcher must answer ok listing its items, got ${JSON.stringify(first).slice(0, 300)}`);
      } else {
        items.forEach((it, i) => {
          if (it.ok !== false || !isCode(it.refusal?.error)) {
            problems.push(`${verb} (${mode}): item ${i} expected the refusal ${code}, got ${JSON.stringify(it).slice(0, 200)}`);
          }
        });
      }
    } else if (first.ok !== false) {
      problems.push(`${verb} (${mode}): expected a refusal, got ok ${JSON.stringify(first).slice(0, 200)}`);
    } else if (!isCode(first.error)) {
      problems.push(`${verb} (${mode}): expected ${code}, got ${first.error}`);
    } else if (own?.cause !== undefined && first.cause?.error !== own.cause) {
      problems.push(`${verb} (${mode}): expected ${code} caused by ${own.cause}, got cause ${JSON.stringify(first.cause)}`);
    }
    // A per-row reporter answers ok, and its answer is its memo: it may write that, and nothing it booked.
    if (!perRow && wrote.length > 0) problems.push(`${verb} (${mode}): the refused call wrote ${wrote.join(', ')}`);
    if (perRow) {
      // Beyond its memo a reporter may write only its own report and setup tables (PER_ROW_WRITES); a journal row or
      // any other table (a register, a cash account, a payment) is a booking of a locked row that leaked.
      const allowed = new Set([...MEMO_TABLES, ...(PER_ROW_WRITES[verb] ?? [])]);
      const stray = wrote.filter((t) => !allowed.has(t));
      if (stray.length > 0) problems.push(`${verb} (lock): every row was locked, yet the call wrote ${stray.join(', ')}`);
    }

    // The retry: the same key for a refusal; a new key for a per-row reporter's next import (its key keeps the report);
    // the named step where the act's word already stands (BOOKED_BY_STEP).
    const from = maxEntryRowid(w.db);
    const newKey = `${w.input.idempotencyKey}:after-unlock`;
    const byStep = perRow && BOOKED_BY_STEP.includes(verb);
    const retryInput = byStep ? stepInput(w, newKey) : perRow ? { ...w.input, idempotencyKey: newKey } : w.input;
    const call = byStep ? () => getAction('book_settlement_sales').run(w.fx.deps, retryInput) : () => w.run(retryInput);
    const retry = call();
    if (retry.ok !== true) {
      problems.push(`${verb} (${mode}): the retry with the same key must post, got ${JSON.stringify(retry).slice(0, 300)}`);
    } else if (dispatcher && !(itemsOf(retry) ?? [{ ok: false }]).every((it) => it.ok === true)) {
      problems.push(`${verb} (${mode}): the retry with the same key must book every item, got ${JSON.stringify(retry).slice(0, 300)}`);
    } else {
      // Exactly once: the retry adds exactly the entries the verb's own clean call posts (the discovery count), and
      // the same retry again adds none. "At least one" would pass a double post.
      const added = entriesSince(w.db, from).length;
      if (added !== posts) {
        problems.push(`${verb} (${mode}): the retry must post exactly ${posts} entr${posts === 1 ? 'y' : 'ies'}, it posted ${added}${added === 0 ? ' (a stored answer replayed)' : ''}`);
      }
      const again = maxEntryRowid(w.db);
      call();
      const extra = entriesSince(w.db, again).length;
      if (extra !== 0) problems.push(`${verb} (${mode}): a second call with the retry's key posted ${extra} more entr${extra === 1 ? 'y' : 'ies'} (not once)`);
    }
    for (const s of recordedScopes(w.db)) reached.add(s);
  } finally {
    ruleArmed = false;
    w.fx.deps.store.close();
  }
  return problems;
}

test('US-A24.84 (a): under a period lock every posting verb refuses, writes nothing, and the same key posts after the unlock', () => {
  const verbs = postingVerbs();
  assert.ok(verbs.length > 20, `the walk found only ${verbs.length} posting verbs: the discovery broke`);
  const problems = verbs.flatMap(({ verb, locks, posts }) => walkOne(verb, locks, 'lock', posts));
  assert.deepEqual(problems, [], `${problems.length} posting verb(s) kept a refusal or wrote under it:\n${problems.join('\n')}`);
});

test('US-A24.84 (b): a posting rule\'s abort stops every posting verb whole, imports included, and the same key posts once it is quiet', () => {
  assert.equal(typeof PostingRuleAbort, 'function', 'postEntry.js exports no PostingRuleAbort: a posting rule has no way to stop a composite whole');
  const problems = postingVerbs().flatMap(({ verb, locks, posts }) => walkOne(verb, locks, 'rule', posts));
  assert.deepEqual(problems, [], `${problems.length} posting verb(s) stored, swallowed or mis-answered the abort:\n${problems.join('\n')}`);
});

test('US-A24.84: the walk reached every engine-internal posting scope (a scope no fixture reached is named)', () => {
  assert.ok(reached.size > 0, 'run with the walks above');
  const missing = INTERNAL_POST_SCOPES.filter((s) => !reached.has(s));
  assert.deepEqual(missing, [], `no walked verb posted under: ${missing.join(', ')}`);
});

test('US-A24.84: the per-row reporters are real posting verbs of the walk (the exemption list cannot go stale)', () => {
  const walked = new Set(postingVerbs().map((v) => v.verb));
  for (const verb of Object.keys(PER_ROW_REPORTERS)) assert.ok(walked.has(verb), `${verb} is exempt but the walk does not post with it`);
});

test('US-A24.84: BOOKED_BY_STEP names per-row reporters only (the list cannot go stale)', () => {
  for (const verb of BOOKED_BY_STEP) assert.ok(verb in PER_ROW_REPORTERS, `${verb} is no per-row reporter`);
});

test('US-A24.84: LOCK_ANSWERS names walked verbs only (the exemption list cannot go stale)', () => {
  const walked = new Set(postingVerbs().map((v) => v.verb));
  for (const verb of Object.keys(LOCK_ANSWERS)) assert.ok(walked.has(verb), `${verb} has its own lock answer but the walk does not post with it`);
});

test('US-A24.84: NO_POSTING names exactly the verbs whose call writes only drafts (an exemption cannot hide a post)', () => {
  assert.deepEqual([...draftOnlyVerbs()].sort(), Object.keys(NO_POSTING).sort());
  const walked = new Set(postingVerbs().map((v) => v.verb));
  for (const verb of Object.keys(NO_POSTING)) assert.ok(!walked.has(verb), `${verb} is in NO_POSTING but its call posts`);
});

test('US-A24.84: CREATES_ITS_BOOK names walked verbs that post only into a book the fresh world lacks', () => {
  const byVerb = new Map(postingVerbs().map((v) => [v.verb, v.locks]));
  for (const verb of Object.keys(CREATES_ITS_BOOK)) {
    assert.ok(byVerb.has(verb), `${verb} is in CREATES_ITS_BOOK but the walk does not post with it`);
    const w = world(verb);
    try {
      const born = byVerb.get(verb).filter((l) => bookExists(w.db, l.workspaceId));
      assert.deepEqual(born, [], `${verb} posts into a book that exists before the call: lock it instead of exempting it`);
    } finally {
      w.fx.deps.store.close();
    }
  }
});
