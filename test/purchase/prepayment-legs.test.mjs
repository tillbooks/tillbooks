// A47, paper §3: what a part of an Anzahlung takes from each leg, and which input VAT it gives back. Invented figures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { takeFromLegs, legsAfter, legsTotal, vatSurplus, releaseOf } from '../../dist/core/purchase/prepaymentLegs.js';

const leg = (taxCode, baseMinor, taxMinor, vatAccountId = taxCode === null ? null : 'a1170') => ({ taxCode, vatAccountId, baseMinor, taxMinor });
const figures = (legs) => legs?.map((l) => [l.baseMinor, l.taxMinor]);

test('the whole Anzahlung empties every leg', () => {
  assert.deepEqual(figures(takeFromLegs([leg('N', 300000, 24300)], 324300)), [[300000, 24300]]);
});

test('without VAT a part is the part', () => {
  assert.deepEqual(figures(takeFromLegs([leg(null, 324300, 0)], 100001)), [[100001, 0]]);
});

test('a credit note emptied one code: a part takes from the other only, with its own tax', () => {
  const left = legsAfter([leg('N', 100000, 8100), leg('R', 50000, 1300)], [leg('N', 100000, 8100)]);
  assert.deepEqual(figures(takeFromLegs(left, 25650)), [[0, 0], [25000, 650]]);
});

test('the same code on two VAT accounts stays two legs', () => {
  const left = legsAfter([leg('N', 100000, 8100, 'a1170'), leg('N', 100000, 8100, 'a1171')], [leg('N', 100000, 8100, 'a1171')]);
  assert.deepEqual(figures(left), [[100000, 8100], [0, 0]]);
});

test('nothing, more than is open and half a unit are no part', () => {
  const left = [leg('N', 300000, 24300)];
  for (const amount of [0, -1, 324301, 1.5, Number.NaN]) assert.equal(takeFromLegs(left, amount), null);
});

test('one unit of base and one of tax cannot be told apart: one unit is refused, all is not', () => {
  assert.equal(takeFromLegs([leg('N', 1, 1)], 1), null);
  assert.deepEqual(figures(takeFromLegs([leg('N', 1, 1)], 2)), [[1, 1]]);
});

test('large amounts keep every unit', () => {
  const left = [leg('N', 900_000_000_000_000, 72_900_000_000_000)];
  const takes = takeFromLegs(left, 333_333_333_333_333);
  assert.equal(legsTotal(takes), 333_333_333_333_333);
});

test('at random: the parts add up, never exceed their leg, a tax never stands without a base, and the end is empty', () => {
  let seed = 20261225;
  const next = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const rates = { N: 810, R: 260, S: 380 };
  let parts = 0;
  let refused = 0;
  for (let run = 0; run < 6000; run += 1) {
    let left = ['N', 'R', 'S'].slice(0, 1 + next(3)).map((code) => {
      const base = 13 + next(run % 2 === 0 ? 400 : 400000);
      return leg(code, base, Math.round((base * rates[code]) / 10000));
    });
    while (legsTotal(left) > 0) {
      const open = legsTotal(left);
      const amount = next(6) === 0 ? open : 1 + next(open);
      const takes = takeFromLegs(left, amount);
      if (takes === null) {
        refused += 1;
        assert.ok(open <= 12, `refused ${amount} of ${open}`);
        left = legsAfter(left, takeFromLegs(left, open));
        continue;
      }
      parts += 1;
      assert.equal(legsTotal(takes), amount);
      const rest = legsAfter(left, takes);
      for (const [i, t] of takes.entries()) {
        assert.ok(t.baseMinor >= 0 && t.taxMinor >= 0 && rest[i].baseMinor >= 0 && rest[i].taxMinor >= 0);
        assert.ok(t.taxMinor === 0 || t.baseMinor > 0, 'a tax taken without a base');
        assert.ok(rest[i].taxMinor === 0 || rest[i].baseMinor > 0, 'a tax left without a base');
        // `postEntry` allows 1.10 francs beside base times rate.
        assert.ok(Math.abs(t.taxMinor - (t.baseMinor * rates[t.taxCode]) / 10000) <= 3);
      }
      left = rest;
    }
  }
  assert.ok(parts > 15000 && refused < parts / 100, `${parts} parts, ${refused} refused`);
});

test('the surplus is what the final bill does not claim', () => {
  const takes = [leg('N', 300000, 24300)];
  assert.equal(vatSurplus(takes, 81000), 0);
  assert.equal(vatSurplus(takes, 24300), 0);
  assert.equal(vatSurplus(takes, 16200), 8100);
  assert.equal(vatSurplus(takes, 0), 24300);
  assert.equal(vatSurplus(takes, -500), 24300);
});

test('a surplus kept: the base is split so that code, base and tax fit', () => {
  assert.deepEqual(releaseOf([leg('N', 300000, 24300)], 8100), [
    { taxCode: 'N', vatAccountId: 'a1170', codedBaseMinor: 200000, givenBackMinor: 16200, plainBaseMinor: 100000, keptMinor: 8100 },
  ]);
});

test('nothing kept and all kept', () => {
  const [all] = releaseOf([leg('N', 300000, 24300)], 0);
  assert.deepEqual([all.codedBaseMinor, all.givenBackMinor, all.plainBaseMinor, all.keptMinor], [300000, 24300, 0, 0]);
  const [none] = releaseOf([leg('N', 300000, 24300)], 24300);
  assert.deepEqual([none.codedBaseMinor, none.givenBackMinor, none.plainBaseMinor, none.keptMinor], [0, 0, 300000, 24300]);
  const [bare] = releaseOf([leg(null, 324300, 0)], 0);
  assert.deepEqual([bare.codedBaseMinor, bare.plainBaseMinor], [0, 324300]);
  assert.throws(() => releaseOf([leg('N', 300000, 24300)], 24301), RangeError);
});

test('two codes: what is kept is spread over both, and nothing is lost', () => {
  const takes = [leg('N', 100000, 8100), leg('R', 50000, 1300)];
  const parts = releaseOf(takes, 4700);
  assert.equal(parts.reduce((n, p) => n + p.keptMinor, 0), 4700);
  for (const [i, p] of parts.entries()) {
    assert.equal(p.codedBaseMinor + p.plainBaseMinor, takes[i].baseMinor);
    assert.equal(p.givenBackMinor + p.keptMinor, takes[i].taxMinor);
    assert.ok(Math.abs(p.givenBackMinor - (p.codedBaseMinor * [810, 260][i]) / 10000) < 2);
  }
});
