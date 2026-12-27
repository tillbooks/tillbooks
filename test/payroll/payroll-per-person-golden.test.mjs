// @ts-check
// D296 (A24 US-A24.9, critic 18.12.2026 F4): UNDER `payroll.gl_detail = per_person` EVERY PAYROLL WRITE VERB IS
// TODAY'S, BYTE FOR BYTE. For every verb of lint (b)'s driven list (derived from the registry), the conformance
// scenario runs with the canary person in every string input, the bank's return of every payment order it made is
// imported, and its answer, the journal rows, the bank rows (the D81 fan-out) and the files linked to an entry are
// compared with the golden recorded at the merge base (`1b782e800`, before the summary path existed), with the
// fixture's frozen clock and seeded ids. The golden is NEVER re-recorded on the branch that changes the posting.
//
// SYNTHETIC BY CONSTRUCTION: the canary person is invented (d296-support.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

import { getAction } from '../../dist/api/registry.js';
import { CANARY_TOKENS, GOLDEN_MERGE_BASE, derivePayrollWriteVerbs, goldenRecordingRefusal, importPayrollReturns, isExpenseVerb, ledgerAndBankRows, runScenario } from './d296-support.mjs';

import { LIVE_ONLY_VERBS } from './guard-support.mjs';

const GOLDEN = new URL('./fixtures/payroll-per-person-golden.json', import.meta.url);

/**
 * Columns added to the dumped tables AFTER the merge base, with the capability that added them. The golden compares
 * the columns that exist at the merge base; each column here is asserted NULL on every row instead (D278: a new
 * control ships off, so a one-person book's payroll writes leave it empty). The golden is never re-recorded to hide a
 * value: a writer that fills one of these columns fails the NULL assertion, not the golden.
 */
const ADDED_AFTER_MERGE_BASE = /** @type {Record<string, string[]>} */ ({
  // A46 K2 (US-A46.85): the partner company of a line on a Konzernkonto.
  // D285 KR1 (US-A01.K28): the project on the journal line. A payroll write never sets it (the wage journal keeps
  // its project per line in its own table, read by the link run through the door), so it is NULL on every row.
  journal_line: ['ic_partner_company', 'project_id'],
});
// D285 KR2 (US-A01.K31): the engine's difference mark on a journal line. A payroll write never sets it (only a payment
// write-off, the FX plug and the Kasse count difference do), so it is NULL on every row. Kept as its own statement so
// it merges beside KR1's project_id line.
(ADDED_AFTER_MERGE_BASE.journal_line ??= []).push('axis_exempt');
// Train 13 (`core/vat/reversalDay.ts`): the day a reversal undoes, filled only when the VAT rates changed in between.
(ADDED_AFTER_MERGE_BASE.journal_entry ??= []).push('reversed_day');

/** The rows with every post-merge-base column taken off, after collecting each one that is not NULL. */
function atMergeBaseShape(rows, filled) {
  /** @type {Record<string, unknown[]>} */
  const out = {};
  for (const [table, list] of Object.entries(rows)) {
    const added = ADDED_AFTER_MERGE_BASE[table] ?? [];
    out[table] = /** @type {Record<string, unknown>[]} */ (list).map((row) => {
      const copy = { ...row };
      for (const column of added) {
        if (copy[column] !== null && copy[column] !== undefined) filled.push(`${table}.${column}=${JSON.stringify(copy[column])}`);
        delete copy[column];
      }
      return copy;
    });
  }
  return out;
}

/** One verb's whole output under today's default, as text, and every post-merge-base column a write filled. */
function outputOf(verb) {
  const { fx, answer } = runScenario(verb, { canary: true });
  const imports = importPayrollReturns(fx);
  /** @type {string[]} */
  const filled = [];
  const rows = atMergeBaseShape(ledgerAndBankRows(fx), filled);
  return { text: JSON.stringify({ answer, imports, rows }), filled };
}

/**
 * Lohn L2 (D282 point 10): a verb whose ActionDef carries `realm: 'shadow'` did not exist at the merge base and writes
 * only the workspace's shadow file, so it has no golden to equal; instead it is held to writing NO journal, bank or
 * file row at all (below), which is stricter than any golden.
 */
const isShadowVerb = (v) => getAction(v)?.realm === 'shadow';
const DRIVEN = derivePayrollWriteVerbs().filter((v) => !isExpenseVerb(v) && !isShadowVerb(v));
const SHADOW_DRIVEN = derivePayrollWriteVerbs().filter(isShadowVerb);

if (process.env.D296_RECORD_GOLDEN === '1') {
  // Code critic 19.12.2026 F5: recording refuses unless the dist was built from the merge base's own source.
  const refusal = goldenRecordingRefusal();
  if (refusal !== null) throw new Error(`D296_RECORD_GOLDEN refused: ${refusal}. The golden is recorded only at ${GOLDEN_MERGE_BASE}.`);
  const out = {};
  for (const v of DRIVEN) out[v] = outputOf(v).text;
  writeFileSync(GOLDEN, `${JSON.stringify({ _note: 'Recorded at the merge base 1b782e800 with the canary inputs; never re-record on the summary branch.', verbs: out }, null, 1)}\n`);
}

test('the golden cannot be re-recorded on this branch: the recording guard refuses here (F5)', () => {
  const refusal = goldenRecordingRefusal();
  assert.notEqual(refusal, null, 'on the summary branch the source is not the merge base, so recording must refuse');
  assert.match(String(refusal), /merge base|glDetail|older/);
});

const golden = /** @type {{ verbs: Record<string, string> }} */ (JSON.parse(readFileSync(GOLDEN, 'utf8')));

test('the golden covers every driven payroll write verb (a new verb needs its golden from the merge base)', () => {
  assert.deepEqual(Object.keys(golden.verbs).sort(), [...DRIVEN].sort());
});

// Lohn L1c (and Q04 L5 slice A): a verb that did not exist at the merge base has no merge-base golden. It is named here with its birth, and
// its golden is pinned at birth under per_person (the same canary inputs) and compared byte for byte from then on.
const BORN_AFTER_MERGE_BASE = ['hr_employments_set', 'payroll_claim_settle'];

test('a verb born after the merge base is named with its birth, and only such a verb (its golden pinned at birth)', () => {
  const born = /** @type {{ bornAfterMergeBase?: Record<string, string> }} */ (golden).bornAfterMergeBase ?? {};
  assert.deepEqual(Object.keys(born).sort(), BORN_AFTER_MERGE_BASE);
  for (const v of BORN_AFTER_MERGE_BASE) {
    assert.ok(typeof golden.verbs[v] === 'string', `${v}: its golden is recorded`);
    assert.match(born[v] ?? '', /did not exist at the merge base/);
  }
});

for (const verb of DRIVEN) {
  test(`per_person: ${verb} answers and writes byte for byte as at the merge base`, () => {
    const { text, filled } = outputOf(verb);
    assert.deepEqual(filled, [], 'a column added after the merge base is NULL on every row a payroll write makes (D278)');
    assert.equal(text, golden.verbs[verb]);
  });
}

// Lohn L7: the three verbs of the in-house engine that are meant to write a journal; nothing else of the bank or the files, and nobody's name.
const BOOKING_VERBS = ['payroll_run_pay', 'payroll_run_post', 'payroll_run_reverse'];

for (const verb of BOOKING_VERBS) {
  test(`per_person: ${verb} writes one journal entry and no bank or file row, and names nobody (L7)`, () => {
    const { fx, before, answer } = runScenario(verb, { canary: true });
    assert.deepEqual([answer.ok, answer.realm], [true, 'live'], JSON.stringify(answer));
    const rows = ledgerAndBankRows(fx);
    const moved = Object.keys(rows).filter((table) => JSON.stringify(rows[table]) !== JSON.stringify(before[table]));
    assert.deepEqual(moved.filter((table) => !table.startsWith('journal_')), []);
    assert.equal(rows.journal_entry.length, before.journal_entry.length + 1);
    for (const token of CANARY_TOKENS) assert.ok(!JSON.stringify(rows).includes(token), `${verb}: ${token}`);
  });
}

for (const verb of SHADOW_DRIVEN.filter((v) => !BOOKING_VERBS.includes(v))) {
  test(`per_person: the shadow verb ${verb} writes no journal, bank or file row (L2)`, () => {
    // A shadow write is a person's act, so the scenario runs it as the Studio seat (`PERSON_SEAT_VERBS`).
    const { fx, before, answer } = runScenario(verb, { canary: true });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    // Lohn L4: a release and a correction exist only in a book switched over; their scenario paid a wage before the call.
    const live = LIVE_ONLY_VERBS.includes(verb);
    assert.equal(answer.realm, live ? 'live' : 'shadow');
    const rows = ledgerAndBankRows(fx);
    if (live) assert.deepEqual(rows, before, `${verb} wrote a journal, bank or file row`);
    else for (const [table, list] of Object.entries(rows)) assert.deepEqual(list, [], `${verb} wrote ${table}`);
  });
}
