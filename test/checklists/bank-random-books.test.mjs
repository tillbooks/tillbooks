/**
 * «Bankauszug per Jahresende stimmt» over random books (G22 §12.6): green is earned, and green can be reached.
 *
 * The books are the same on every run. `TILL_RANDOM_BOOKS=5000` takes more of them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { EVENT_NAMES, PAIRS, run } from '../support/bank-random-books.mjs';

const more = Number(process.env.TILL_RANDOM_BOOKS ?? 0);
const EARNED = more || 300;
const REACHED = more || 200;

/** What broke, one line per name with the first book that shows it. */
function told(broken) {
  const names = new Map();
  for (const x of broken) names.set(x.name, { ...x, n: (names.get(x.name)?.n ?? 0) + 1, ...(names.has(x.name) ? { seed: names.get(x.name).seed, after: names.get(x.name).after } : {}) });
  return [...names.values()].sort((p, q) => q.n - p.n).map((x) => `${x.n} x ${x.name} (first in book ${x.seed}, after ${x.after})`).join('\n');
}

test('green is earned: no random book is green without a comparison of every bank account', (t) => {
  const { broken, met, leftover } = run('earned', 1, EARNED);
  for (const pair of PAIRS) assert.ok((met.get(pair) ?? 0) >= 10, `«${pair}» came up ${met.get(pair) ?? 0} times`);
  for (const name of EVENT_NAMES) assert.ok((met.get(name) ?? 0) >= EARNED / 5, `«${name}» was drawn ${met.get(name) ?? 0} times`);
  t.diagnostic(`${EARNED} books; money left where no line is kept (§12.5): ${leftover} green books`);
  assert.equal(broken.length, 0, told(broken));
});

test('green can be reached: with every booking made and every true balance typed, a random book is green', () => {
  const { broken } = run('reached', 100_001, 100_000 + REACHED);
  assert.equal(broken.length, 0, told(broken));
});
