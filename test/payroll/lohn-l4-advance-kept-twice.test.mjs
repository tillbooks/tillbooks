// @ts-nocheck
// Lohn L4, R-L90: two standing runs that kept the same advance (a double storno). The person was docked twice; what was
// kept too much is named, covers the next advance, and 1140 is explained to the Rappen. It was wrong before L4 as well.
// SYNTHETIC BY CONSTRUCTION (`lohn-l1c-support.mjs`).

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAccount } from '../../dist/core/accounts/accounts.js';
import { listPayrollNetPayRuns } from '../../dist/core/payroll/payout.js';
import { advance, bal, book27, must, pay, set, stornoOn } from './lohn-l4-support.mjs';

const LINES = (t) => [{ employeeId: t.P, netMinor: 400000 }, { employeeId: t.Q, netMinor: 500000 }];
const list = (t) => must(listPayrollNetPayRuns(t.ctx, {}));
const twice = (answer) => (answer.warnings ?? []).filter((w) => w.code === 'advance_offset_twice');
/** Open less kept too much over all advances is the balance of 1140 (no claim is open in these books). */
const explained = (t) => {
  const n = list(t).advances.reduce((sum, a) => sum + a.openMinor - (a.overOffsetMinor ?? 0), 0);
  assert.equal(n, bal(t, '1140'));
  return n;
};

/** An advance of 3000 that the runs of January and of February both kept: January was reversed and revived. */
function keptTwice() {
  const t = book27({ advances: true });
  const adv = must(advance(t, 3000, '2027-01-05', 'a1'));
  const jan = must(pay(t, '2027-01', LINES(t), 'jan'));
  const rev = stornoOn(t, jan.entryId, '2027-02-01', 'jan-rev');
  const feb = must(pay(t, '2027-02', LINES(t), 'feb'));
  const revived = stornoOn(t, rev, '2027-03-01', 'jan-back');
  return { t, adv, jan, feb, revived };
}

test('kept twice: the list and the next run name the advance, both runs and what the person is owed', () => {
  const { t, adv, jan, feb } = keptTwice();
  assert.equal(explained(t), -3000);
  const row = list(t).advances[0];
  assert.deepEqual([row.openMinor, row.overOffsetMinor], [0, 3000]);
  const expected = [{ employeeId: t.P, advanceId: adv.advanceId, overOffsetMinor: 3000, runIds: [jan.runId, feb.runId] }];
  assert.deepEqual(twice(list(t)).map((w) => w.advances), [expected]);
  const look = must(pay(t, '2027-03', LINES(t), 'look', { confirm: false }));
  assert.deepEqual([twice(look).map((w) => w.advances), look.preview.totalOffsetMinor], [[expected], 0]);
  assert.deepEqual(twice(must(pay(t, '2027-03', [{ employeeId: t.Q, netMinor: 100 }], 'q', { confirm: false }))), [], 'only on a list with the person');
});

test('kept twice: the next advances are covered by it first, and only the rest is deducted', () => {
  const { t } = keptTwice();
  must(advance(t, 1000, '2027-03-05', 'a2'));
  assert.equal(explained(t), -2000);
  must(advance(t, 5000, '2027-03-06', 'a3'));
  assert.equal(explained(t), 3000);
  assert.deepEqual(list(t).advances.map((a) => a.openMinor), [3000, 0, 0]);
  assert.deepEqual(twice(list(t)), []);
  const run = must(pay(t, '2027-03', LINES(t), 'mar'));
  assert.equal(run.run.totalOffsetMinor, 3000);
  assert.equal(explained(t), 0);
});

test('kept twice on one account never covers an advance on another: each account is explained by itself', () => {
  const { t } = keptTwice();
  must(createAccount(t.ctx, { number: '1145', name: 'Vorschüsse neu', type: 'asset', idempotencyKey: 'acc-1145' }));
  set(t, 'payroll.advance_account', '1145');
  must(advance(t, 1000, '2027-03-05', 'a2'));
  assert.deepEqual(list(t).advances.map((a) => [a.openMinor, a.overOffsetMinor ?? 0]), [[1000, 0], [0, 3000]]);
  const run = must(pay(t, '2027-03', LINES(t), 'mar'));
  assert.equal(run.run.totalOffsetMinor, 1000);
  assert.deepEqual([bal(t, '1140'), bal(t, '1145')], [-3000, 0]);
});

test('kept twice: reversing one of the two runs puts it right', () => {
  const { t, feb } = keptTwice();
  stornoOn(t, feb.entryId, '2027-03-02', 'feb-rev');
  assert.equal(explained(t), 0);
  assert.deepEqual(twice(list(t)), []);
});

test('an advance reversed after a run kept it is owed to the person as well', () => {
  const t = book27({ advances: true });
  const adv = must(advance(t, 3000, '2027-01-05', 'a1'));
  must(pay(t, '2027-01', LINES(t), 'jan'));
  stornoOn(t, adv.entryId, '2027-02-01', 'a1-rev');
  assert.equal(explained(t), -3000);
  assert.deepEqual([list(t).advances[0].status, list(t).advances[0].overOffsetMinor], ['reversed', 3000]);
});

test('US-Q02.15: what was kept too much makes room under the advance limit', () => {
  const { t } = keptTwice();
  set(t, 'payroll.advance_limit_pct', 1);
  const over = advance(t, 7001, '2027-03-05', 'over');
  assert.deepEqual([over.error, over.limitMinor, over.openMinor], ['advance_over_limit', 4000, -3000]);
  must(advance(t, 7000, '2027-03-05', 'fits'));
});

test('a book where nothing was kept twice says nothing of it', () => {
  const t = book27({ advances: true });
  must(advance(t, 3000, '2027-01-05', 'a1'));
  must(pay(t, '2027-01', LINES(t), 'jan'));
  assert.equal(explained(t), 0);
  assert.equal('overOffsetMinor' in list(t).advances[0], false);
  assert.equal('warnings' in list(t), false);
});
