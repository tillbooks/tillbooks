/**
 * THE ONE DOOR, its pass-through and its event list (G24 US-G24.46, slice K6b).
 *
 *  1. The observer seam at the door's one hand-over is a test seam only: no file of `src/` calls it.
 *  2. Over the whole golden corpus (every write verb's conformance scenario and every scripted path), the observer
 *     sees every hand-over: each event reaches the primitive its declaration names (the twin of the primitive the
 *     poster called before K6b), an internal twin always carries an internal scope and the public one never does, and
 *     the input the primitive receives is the very object the poster passed (the door copies nothing, adds nothing), and
 *     the entry each hand-over posted, read back by its id, carries that input's date, reference, text, source and
 *     lines (critic K6B-L4: the observer runs after the primitive, so a hand-over that changed the input reds here).
 *  3. The list test: the corpus posts every event of `POSTING_EVENTS` at least once, so the golden key list compares
 *     the scope and the key of every moved poster. An event the corpus never posts fails here by name.
 *  4. In K6b every event is `explicit` only, declares no role, and names declarations that exist.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { POSTING_EVENTS, observePostingDoorForTests } from '../../dist/core/ledger/postingRules/door.js';
import { recordCorpus } from '../support/golden-journal.mjs';

const SRC = fileURLToPath(new URL('../../src', import.meta.url));

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

/**
 * OWED, recorded by name (D59): events the golden corpus does not post yet. Empty since the two scripted paths
 * `verkauf.dunning_fee_recovered` and `settlement.payout_earlier_period` joined the corpus (recorded on 751debc01, the
 * engine before K6 and K6b). The test fails when the owed set and the missing set differ, so the list can only shrink.
 */
const OWED_CORPUS_PATHS = Object.freeze([]);

const PRIMITIVE_OF = { postEvent: 'postEntry', postEventInternal: 'postEntryInternal', postEventInternalChecked: 'postEntryInternalChecked' };

test('the observer seam is a test seam: no file of src/ calls observePostingDoorForTests', () => {
  const callers = walk(SRC).filter((f) => !f.endsWith('postingRules/door.ts') && /observePostingDoorForTests\s*\(/.test(readFileSync(f, 'utf8')));
  assert.deepEqual(callers, []);
});

// The callers of the posting primitives and their wrappers are censused at CALL-SITE grain, with their line kinds and
// the verbs that reach them, in `posting-door-census.test.mjs` (it replaced the file-grain floor that stood here).

test('POSTING_EVENTS in K6b: every event is explicit only, declares no role, and names declarations that exist', () => {
  for (const [event, d] of Object.entries(POSTING_EVENTS)) {
    assert.deepEqual([...d.lineKinds], ['explicit'], `${event}: K6b posts explicit lines only`);
    assert.deepEqual([...d.roles], [], `${event}: no role before K9a`);
    assert.ok(d.declarations.length > 0, `${event}: names who posts it`);
    for (const decl of d.declarations) {
      const [file, name] = decl.split('#');
      const text = readFileSync(join(SRC, 'core', file), 'utf8');
      assert.ok(new RegExp(`\\b${name}\\b`).test(text), `${event}: ${decl} exists`);
      assert.ok(text.includes(`'${event}'`), `${event}: ${file} names the event at its door call`);
    }
    for (const c of d.correctedBy) assert.ok(c in POSTING_EVENTS, `${event}: its correcting event ${c} is declared`);
  }
});

test('the door is a pure pass-through on the whole corpus, and the corpus posts every declared event', () => {
  /** @type {Map<string, number>} */
  const seen = new Map();
  const problems = [];
  let readBack = 0;
  observePostingDoorForTests(({ primitive, event, input, scope, ctx, result }) => {
    seen.set(event, (seen.get(event) ?? 0) + 1);
    // K6B-L4: what was POSTED is the input the poster handed the door (an observation before the call alone missed a
    // hand-over that changed the input after it). Read back by the answer's entry id.
    if (result?.ok === true && typeof result.entryId === 'string') {
      const entry = ctx.store.db.prepare('SELECT date, ref, description, source FROM journal_entry WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, result.entryId);
      const lines = ctx.store.db
        .prepare('SELECT account_id AS account, debit_minor AS d, credit_minor AS c FROM journal_line WHERE entry_id = ? ORDER BY rowid')
        .all(result.entryId);
      const posted = { date: entry?.date, ref: entry?.ref ?? null, description: entry?.description ?? null, source: entry?.source, lines: lines.map((l) => [l.account, l.d, l.c]) };
      const handed = { date: input.date, ref: input.ref ?? null, description: input.description ?? null, source: input.source, lines: input.lines.map((l) => [l.account, l.debit ?? 0, l.credit ?? 0]) };
      if (JSON.stringify(posted) !== JSON.stringify(handed)) problems.push(`${event}: posted ${JSON.stringify(posted)} is not what the poster handed the door ${JSON.stringify(handed)}`);
      else readBack += 1;
    }
    const decl = POSTING_EVENTS[event];
    if (decl === undefined) {
      problems.push(`an undeclared event reached the door: ${event}`);
      return;
    }
    if (PRIMITIVE_OF[decl.door] !== primitive) problems.push(`${event}: handed to ${primitive}, its declaration says ${decl.door}`);
    if (primitive === 'postEntry' && scope !== null) problems.push(`${event}: the public twin carried a scope`);
    if (primitive !== 'postEntry' && (typeof scope !== 'string' || !scope.endsWith('_internal'))) problems.push(`${event}: an internal twin without an internal scope`);
    if (input === null || typeof input !== 'object' || typeof input.idempotencyKey !== 'string') problems.push(`${event}: the input is not the poster's PostEntryInput`);
  });
  try {
    recordCorpus();
  } finally {
    observePostingDoorForTests(null);
  }
  assert.deepEqual(problems.slice(0, 5), [], `${problems.length} problems`);
  assert.ok(readBack > 0, 'the corpus posted entries the test read back');
  const never = Object.keys(POSTING_EVENTS).filter((e) => !seen.has(e));
  assert.deepEqual(never.sort(), [...OWED_CORPUS_PATHS].sort(), 'every event of POSTING_EVENTS but the owed ones is posted at least once by the golden corpus');
});
