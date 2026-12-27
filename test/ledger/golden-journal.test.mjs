/**
 * THE GOLDEN JOURNAL (G24 US-G24.39, U-2): every book posts byte for byte as it did before K6 and K6b.
 *
 * `golden-journal.json` beside this file was recorded ONCE by `test/support/golden-journal.mjs --record`, on the
 * engine as it stood before the first engine commit of K6 (a commit that changed no engine file), over a synthetic
 * corpus: every write verb's conformance scenario plus the scripted Verkauf, Einkauf, cost-centre, foreign-currency and
 * tax-code paths (the last three re-recorded on the pre-K6 engine 751debc01 for K6-M2). This suite records the
 * same corpus on the engine as it stands now and compares, path by path:
 *  - the journal, per line: date, account number, debit and credit (own and base currency), tax code, tax base, tax
 *    amount, cost centre, currency, ref, description and source (no ids, no timestamps, no keys);
 *  - the legal status of every row of every document family the path touched (K6's own proof that a status writer
 *    moved onto the one door leaves every document where it left it).
 *
 * A difference names the path and the first entry that moved. NEVER re-record the file in a commit that changes the
 * engine: a deliberate change of what posts re-records it in its own commit, reviewed by a non-author (US-G24.39).
 * A write verb that lands after the recording has no golden row and is not compared; a recorded path that no longer
 * exists fails, because a corpus that shrinks proves less.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { keyHalf, readGolden, readGoldenKeys, recordCorpus, SCRIPTED_PATHS } from '../support/golden-journal.mjs';
import { DEFAULT_TAX_CODES } from '../../dist/core/vat/enums.js';

const golden = readGolden();
const goldenKeys = readGoldenKeys();
const now = recordCorpus();
const nowKeys = keyHalf(now);

/** The first differing index of two arrays, compared as JSON, or -1. */
function firstDiff(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1) if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return i;
  return -1;
}

function compareSection(section) {
  const problems = [];
  for (const [name, was] of Object.entries(golden[section])) {
    const is = now[section][name];
    if (is === undefined) {
      problems.push(`${section}.${name}: recorded in the golden journal but no longer in the corpus`);
      continue;
    }
    if (was.failed !== is.failed) problems.push(`${section}.${name}: failure ${String(was.failed)} became ${String(is.failed)}`);
    const i = firstDiff(was.journal, is.journal);
    if (i !== -1) {
      problems.push(
        `${section}.${name}: journal entry ${i} differs\n  golden: ${JSON.stringify(was.journal[i])}\n  now:    ${JSON.stringify(is.journal[i])}`,
      );
    }
    if (JSON.stringify(was.statuses) !== JSON.stringify(is.statuses)) {
      problems.push(`${section}.${name}: legal statuses differ\n  golden: ${JSON.stringify(was.statuses)}\n  now:    ${JSON.stringify(is.statuses)}`);
    }
  }
  return problems;
}

test('the golden journal is real: it holds posting scenarios, every scripted path, and no failed step', () => {
  const posting = Object.values(golden.scenarios).filter((r) => r.journal.length > 0).length;
  assert.ok(posting >= 100, `only ${posting} scenarios post in the golden journal`);
  assert.deepEqual(Object.keys(golden.paths).sort(), Object.keys(SCRIPTED_PATHS).sort(), 'every scripted path is recorded');
  for (const [name, r] of Object.entries(golden.paths)) {
    assert.equal(r.failed, undefined, `${name} failed when it was recorded`);
  }
  // The Verkauf and Einkauf chains post (an empty chain would prove nothing about the money path).
  for (const name of ['verkauf.quote_order_invoice_pay', 'verkauf.sales_order_delivery_invoice', 'verkauf.credit_note_and_cancel', 'verkauf.dunning_fee_paid', 'einkauf.po_receipt_bill_void', 'einkauf.goods_receipt_reverse_bill_skonto']) {
    assert.ok(golden.paths[name].journal.length > 0, `${name} posts nothing`);
  }
});

test('the golden journal bites on every field it holds: cost centres, foreign currency and every default tax code (K6-M2)', () => {
  const lines = [...Object.values(golden.scenarios), ...Object.values(golden.paths)].flatMap((r) => r.journal.flatMap((e) => e[4]));
  // A line is [account, debit, credit, baseDebit, baseCredit, currency, taxCode, taxBase, taxAmount, costCentre].
  const withCostCentre = lines.filter((l) => l[9] !== null);
  assert.ok(withCostCentre.length >= 6, `only ${withCostCentre.length} lines carry a cost centre`);
  assert.ok(withCostCentre.some((l) => l[2] > 0) && withCostCentre.some((l) => l[1] > 0), 'cost centres on revenue and expense sides');
  const foreign = lines.filter((l) => l[5] !== 'CHF');
  assert.ok(foreign.length >= 12, `only ${foreign.length} foreign-currency lines`);
  assert.ok(new Set(foreign.map((l) => l[5])).size >= 2, 'more than one foreign currency');
  const codes = new Set(lines.map((l) => l[6]).filter((c) => c !== null));
  const missing = DEFAULT_TAX_CODES.map((c) => c.code).filter((c) => !codes.has(c));
  assert.deepEqual(missing, [], 'every default tax code posts somewhere in the corpus');
});

test('every conformance scenario posts byte for byte as when the golden journal was recorded', () => {
  assert.deepEqual(compareSection('scenarios'), []);
});

test('every scripted Verkauf and Einkauf path posts byte for byte and leaves every document in the same status', () => {
  assert.deepEqual(compareSection('paths'), []);
});

/**
 * THE GOLDEN KEY LIST (G24 US-G24.46, K6b): per entry its idempotency key and the memo scopes it was spent under.
 * Recorded with the journal on one commit with no engine change; a poster moved onto the door under another scope or
 * another key fails here even when every line of the journal still agrees.
 */
test('every corpus path posts under the same idempotency keys and memo scopes as when the key list was recorded', () => {
  const problems = [];
  for (const section of ['scenarios', 'paths']) {
    for (const [name, was] of Object.entries(goldenKeys[section])) {
      const is = nowKeys[section][name];
      if (is === undefined) {
        problems.push(`${section}.${name}: recorded in the golden key list but posts nothing now`);
        continue;
      }
      const i = firstDiff(was, is);
      if (i !== -1) problems.push(`${section}.${name}: entry ${i} key or scope differs\n  golden: ${JSON.stringify(was[i])}\n  now:    ${JSON.stringify(is[i])}`);
    }
    for (const name of Object.keys(nowKeys[section])) {
      if (goldenKeys[section][name] === undefined && golden[section][name] !== undefined) problems.push(`${section}.${name}: posts now but has no golden key row`);
    }
  }
  assert.deepEqual(problems, []);
});

test('the golden key list is real: every posted entry of the journal has its key row, and a scope for each key', () => {
  for (const section of ['scenarios', 'paths']) {
    for (const [name, r] of Object.entries(golden[section])) {
      if (r.journal.length === 0) continue;
      assert.equal(goldenKeys[section][name]?.length, r.journal.length, `${section}.${name}: one key row per entry`);
    }
  }
  const all = [...Object.values(goldenKeys.scenarios), ...Object.values(goldenKeys.paths)].flat();
  const unscoped = all.filter(([key, scopes]) => key !== null && scopes.length === 0);
  assert.deepEqual(unscoped, [], 'every keyed entry names the memo scope it was posted under');
});
