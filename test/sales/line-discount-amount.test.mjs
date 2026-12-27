// @ts-nocheck
/**
 * D04 §4.10, points 1 and 3: what a line with a typed discount comes to, and what the parts of an order line come to. The
 * tables of the paper by name, then random orders held against the promises of its proof.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { aboveLine, agreedFor, lineDiscount, lineGross, lineNet, nextPart, orderNet, partDiscount } from '../../dist/core/sales/lineAmount.js';
import { addExact, lessExact, NOTHING, valueOf, whole } from '../../dist/core/sales/unitMath.js';

const pct = (bp) => ({ kind: 'percent', value: bp, qty: null });
const amt = (value, qty = null) => ({ kind: 'amount', value, qty });
const grows = (value, qty) => ({ kind: 'amount_grows', value, qty });

test('one line: the table of point 1', () => {
  const rows = [
    [12000, 13500, pct(1000), 162000, 16200, 145800], [5000, 13500, pct(1000), 67500, 6750, 60750],
    [2000, 41250, amt(5000), 82500, 5000, 77500], [1000, 41250, amt(5000), 41250, 5000, 36250],
    [3000, 35, pct(1000), 105, 11, 94], [1500, 3335, pct(250), 5003, 125, 4878], [3000, 1990, amt(500), 5970, 500, 5470],
    [0, 990, pct(1000), 0, 0, 0], [2000, 500, pct(10000), 1000, 1000, 0], [2000, 500, null, 1000, 0, 1000],
  ];
  for (const [q, p, d, gross, off, net] of rows) assert.deepEqual([lineGross(q, p), lineDiscount(q, p, d), lineNet(q, p, d)], [gross, off, net], `${q} x ${p} ${JSON.stringify(d)}`);
});

test('an amount above the line, and an amount on a line of nothing', () => {
  assert.equal(aboveLine(2000, 2000, amt(5000)), true);
  assert.equal(aboveLine(2000, 2500, amt(5000)), false, 'exactly the line is allowed');
  assert.equal(aboveLine(2000, 2499, amt(5000)), true);
  assert.equal(aboveLine(0, 2500, amt(1)), true);
  assert.equal(aboveLine(0, 2500, grows(1, 1000)), true);
  assert.equal(aboveLine(0, 2500, pct(10000)), false);
  assert.equal(aboveLine(1000, 0, pct(500)), false);
});

test('an amount when the quantity changes: it stays, or it grows from the typed value', () => {
  const off = (d) => [5000, 1000, 3000].map((q) => [lineDiscount(q, 1000, d), lineNet(q, 1000, d)]);
  assert.deepEqual(off(amt(100)), [[100, 4900], [100, 900], [100, 2900]]);
  assert.deepEqual(off(grows(100, 3000)), [[167, 4833], [33, 967], [100, 2900]]);
});

/** A book of one order line: parts are laid, taken back, and the quantity moves. */
const book = (qty, unitPriceMinor, discount) => {
  const line = { qty, unitPriceMinor, discount: discount && discount.kind !== 'percent' ? { ...discount, qty: discount.qty ?? qty } : discount };
  let parts = [];
  const billed = () => ({ qty: parts.reduce((n, p) => addExact(n, p.qty), NOTHING), netMinor: parts.reduce((n, p) => n + p.net, 0) });
  return {
    line, billed,
    bill(q) {
      const quantity = typeof q === 'number' ? whole(q) : q;
      const net = nextPart(line, billed(), quantity);
      const gross = valueOf(quantity, unitPriceMinor);
      assert.ok(net >= 0 && net <= gross, `part ${net} of ${gross}`);
      const part = { qty: quantity, net };
      parts.push(part);
      return part;
    },
    back(part) { parts = parts.filter((p) => p !== part); },
    parts: () => parts,
    net: () => orderNet(line, billed()),
    agreed: () => agreedFor(line, whole(line.qty)),
  };
};

test('the parts of an order: the table of point 3', () => {
  const nets = (b, ...q) => q.map((x) => b.bill(x).net);
  let b = book(3000, 1000, amt(100));
  assert.deepEqual(nets(b, 1000, 1000), [967, 966]);
  b.back(b.parts()[0]);
  assert.deepEqual(nets(b, 2000), [1934]);
  assert.equal(b.billed().netMinor, 2900);
  assert.deepEqual(nets(book(3000, 1000, amt(100)), 1000, 1000, 1000), [967, 966, 967]);
  assert.deepEqual(nets(book(3000, 35, pct(1000)), 1000, 1000, 1000), [31, 32, 31]);
  assert.deepEqual(nets(book(6000, 1, amt(3)), 1000, 1000, 1000, 1000, 1000, 1000), [0, 1, 0, 1, 0, 1]);

  b = book(3000, 1000, amt(100)); b.bill(1000); b.line.qty = 1000;
  assert.equal(b.net(), 967, 'the rest closed');
  b = book(3000, 1000, amt(100)); b.bill(1000); b.line.qty = 5000;
  assert.deepEqual(nets(b, 4000), [3933], 'raised');
  b = book(10000, 10000, amt(50000)); b.line.qty = 20000;
  assert.deepEqual(nets(b, 10000, 10000), [50000, 100000]);
  b = book(10000, 10000, amt(50000)); b.line.qty = 20000; b.bill(10000); b.line.qty = 10000;
  assert.equal(b.net(), 50000);
  b = book(3000, 1000, grows(100, 3000)); b.line.qty = 5000;
  assert.deepEqual(nets(b, 3000, 2000), [2900, 1933]);
  assert.deepEqual(nets(book(10000, 10000, pct(1000)), 10000), [90000]);
  b = book(10000, 10000, pct(1000)); b.line.qty = 12000;
  assert.deepEqual(nets(b, 12000), [108000]);
});

test('what no rule heals: the part that carried the discount is cancelled after a raise', () => {
  const b = book(10000, 10000, amt(50000));
  b.line.qty = 20000;
  const first = b.bill(10000);
  b.bill(10000);
  b.back(first);
  b.line.qty = 10000;
  assert.deepEqual([b.agreed(), b.net()], [50000, 100000]);
});

test('hardest by name', () => {
  let b = book(6000, 1, amt(3));
  const six = [1, 2, 3, 4, 5, 6].map(() => b.bill(1000));
  for (const i of [1, 3, 5]) b.back(six[i]);
  b.line.qty = 3000;
  assert.equal(b.billed().netMinor, 0);
  assert.equal(b.net(), 0);
  b = book(1000, 990, pct(10000));
  assert.equal(b.bill({ num: 1000n, den: 144n }).net, 0, '100 % in parts');
  b = book(1000, 28, grows(6, 200));
  assert.equal(agreedFor(b.line, whole(9800)), 0, 'never below nothing');
  b = book(200, 28, grows(6, 200));
  assert.equal(orderNet({ ...b.line, qty: 9800 }, b.billed()), 0);
});

test('a line in another unit follows the part, and in the order\'s unit it is the part', () => {
  // A pallet of 1000 at 104.90 less 2 %, 900 pieces at 0.10: 90.00 gross, 88.20 net, the link counts 92.52.
  const b = book(1000, 10490, pct(200));
  const part = b.bill({ num: 900n, den: 1n });
  assert.equal(part.net, 9252);
  const gross = lineGross(900000, 10);
  assert.equal(gross - partDiscount(gross, part.net, valueOf(part.qty, 10490), false), 8820);
  assert.equal(partDiscount(5000, 4500, 9999, true), 500);
  assert.equal(partDiscount(0, 0, 0, false), 0);
});

test('the two limits of a part, where the rule alone would pass them', () => {
  // 6 x 0.01 less 0.03 one by one is 0, 1, 0, 1, 0, 1. The three that cost something cancelled, the next piece costs 0.01, not 0.02.
  const pieces = book(6000, 1, amt(3));
  for (let n = 0; n < 6; n++) pieces.bill(1000);
  for (const p of pieces.parts().filter((x) => x.net === 1)) pieces.back(p);
  assert.deepEqual([pieces.billed().netMinor, pieces.bill(1000).net, pieces.bill(2000).net, pieces.net()], [0, 1, 2, 3]);
  // Parts of a unit, whose gross amounts do not add up: never more than the order still comes to ...
  const over = book(1400, 1, amt(1));
  assert.deepEqual([over.bill(600).net, over.bill(800).net, over.net()], [0, 0, 0]);
  // ... and never so little that the rest could not bring it.
  const under = book(1600, 1, amt(1));
  assert.deepEqual([under.bill(1200).net, under.bill(400).net, under.net()], [1, 0, 1]);
});

/** A small generator with a seed, so a red run can be run again. */
const dice = (seed) => { let s = seed; return (n) => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return Math.floor((s / 4294967296) * n); }; };

test('random orders in whole pieces: every part between nothing and its gross, and together what was agreed', () => {
  for (let seed = 1; seed <= 20000; seed++) {
    const r = dice(seed);
    const pieces = 1 + r(12); const price = 1 + r(r(2) ? 40 : 20000); const gross = pieces * price;
    const kind = r(3);
    const d = kind === 0 ? pct(1 + r(10000)) : kind === 1 ? amt(1 + r(gross)) : grows(1 + r(gross), pieces * 1000);
    const b = book(pieces * 1000, price, d);
    // A percent and an amount that grows hold whatever is taken back; an amount that stays only while the order is not raised.
    const raise = r(2) === 1 && kind !== 1;
    for (let act = 0; act < 10; act++) {
      const open = b.line.qty / 1000 - Number(b.billed().qty.num) / 1000;
      const what = r(4);
      if (what <= 1 && open > 0) b.bill((1 + r(open)) * 1000);
      else if (what === 2 && b.parts().length > 0) b.back(b.parts()[r(b.parts().length)]);
      else if (what === 3 && raise) b.line.qty += 1000 * (1 + r(4));
      const net = b.net(); const sum = b.billed().netMinor;
      assert.ok(sum <= net && net - sum <= valueOf(lessExact(whole(b.line.qty), b.billed().qty), price), `seed ${seed}`);
      assert.equal(net, b.agreed(), `seed ${seed}`);
    }
    const left = lessExact(whole(b.line.qty), b.billed().qty);
    if (left.num > 0n) b.bill(left);
    assert.equal(b.billed().netMinor, b.agreed(), `seed ${seed}`);
  }
});

test('random steps: what was agreed for more is never less, and never more than the pieces cost', () => {
  for (let seed = 1; seed <= 20000; seed++) {
    const r = dice(seed);
    const pieces = 1 + r(30); const price = r(5000); const gross = pieces * price;
    if (gross === 0) continue;
    const line = { unitPriceMinor: price, discount: [pct(1 + r(10000)), amt(1 + r(gross), pieces * 1000), grows(1 + r(gross), pieces * 1000)][r(3)] };
    const x = r(60) * 1000; const q = (1 + r(20)) * 1000;
    const step = agreedFor(line, whole(x + q)) - agreedFor(line, whole(x));
    assert.ok(step >= 0 && step <= lineGross(q, price), `seed ${seed}: ${step}`);
  }
});
