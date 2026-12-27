// US-J01.19: the one rule that says who gets which lot, on plain values: a few cases by hand and many at random.
import test from 'node:test';
import assert from 'node:assert/strict';
import { shareLots } from '../../dist/core/inventory/lotShares.js';

const line = (soLineId, takable, over = {}) => ({ soLineId, takable, step: 1, lastsUntil: '2026-07-16', ...over });
const lot = (lotId, goods, expiry = null) => ({ lotId, goods, expiry });
const said = (shares) => shares.map((s) => [s.soLineId, s.lotId, s.named, s.planned]).sort();

test('named goods come first for every line, then the plan follows the turn and what expires first', () => {
  const lines = [line('early', 5), line('late', 5)];
  const lots = [lot('B', 5, '2026-12-01'), lot('A', 5, '2026-09-01')];
  assert.deepEqual(said(shareLots(lines, lots, [], 'first_expired')), [['early', 'A', 0, 5], ['late', 'B', 0, 5]]);
  const asks = [{ soLineId: 'late', lotId: 'A', ask: 4 }];
  assert.deepEqual(said(shareLots(lines, lots, asks, 'first_expired')), [['early', 'A', 0, 1], ['early', 'B', 0, 4], ['late', 'A', 4, 0], ['late', 'B', 0, 1]]);
  assert.deepEqual(said(shareLots(lines, lots, asks, 'named')), [['late', 'A', 4, 0]]);
  assert.deepEqual(shareLots(lines, lots, asks, 'off'), []);
});

test('a planned lot lasts until the day it is needed, a named one is the person\'s word; whole units of the order only', () => {
  const lots = [lot('A', 30, '2026-09-01'), lot('B', 30, null)];
  const far = [line('box', 24, { step: 12, lastsUntil: '2026-10-01' })];
  assert.deepEqual(said(shareLots(far, lots, [], 'first_expired')), [['box', 'B', 0, 24]]);
  assert.deepEqual(said(shareLots(far, lots, [{ soLineId: 'box', lotId: 'A', ask: 12 }], 'first_expired')), [['box', 'A', 12, 0], ['box', 'B', 0, 12]]);
  assert.deepEqual(said(shareLots([line('box', 24, { step: 12 })], [lot('A', 13)], [], 'first_expired')), [['box', 'A', 0, 12]], 'the second box is not opened');
});

/** A small generator with a seed, so a red run can be run again. */
function dice(seed) {
  let s = seed;
  return (n) => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return Math.floor((s / 2147483648) * n);
  };
}

test('4000 random cases: no line gets more than it needs, no lot gives more than it has, named never more than asked', () => {
  for (let seed = 1; seed <= 4000; seed += 1) {
    const d = dice(seed);
    const lots = Array.from({ length: d(5) }, (_, i) => lot(`l${i}`, d(40) - 4, d(3) === 0 ? null : `2026-0${1 + d(9)}-01`));
    const lines = Array.from({ length: d(6) }, (_, i) => line(`s${i}`, d(40), { step: [1, 1, 5, 12][d(4)], lastsUntil: `2026-0${1 + d(9)}-01` }));
    const asks = lines.flatMap((l) => lots.filter(() => d(3) === 0).map((x) => ({ soLineId: l.soLineId, lotId: x.lotId, ask: d(30) })));
    const planned = shareLots(lines, lots, asks, 'first_expired');
    const named = shareLots(lines, lots, asks, 'named');
    for (const shares of [planned, named]) {
      for (const l of lines) {
        const own = shares.filter((s) => s.soLineId === l.soLineId);
        assert.ok(own.reduce((n, s) => n + s.named + s.planned, 0) <= l.takable, `seed ${seed}, line`);
        assert.ok(own.every((s) => s.named % l.step === 0 && s.planned % l.step === 0), `seed ${seed}, whole units`);
      }
      for (const x of lots) assert.ok(shares.filter((s) => s.lotId === x.lotId).reduce((n, s) => n + s.named + s.planned, 0) <= Math.max(0, x.goods), `seed ${seed}, lot`);
      for (const s of shares) assert.ok(s.named <= (asks.find((a) => a.soLineId === s.soLineId && a.lotId === s.lotId)?.ask ?? 0), `seed ${seed}, ask`);
    }
    assert.deepEqual(said(named), said(planned.filter((s) => s.named > 0).map((s) => ({ ...s, planned: 0 }))), `seed ${seed}: the plan takes nothing from a named share`);
  }
});
