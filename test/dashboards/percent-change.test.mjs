// A change is said in percent only where the base carries one: one rule for every figure (S13).
import test from 'node:test';
import assert from 'node:assert/strict';

import { comparesInPercent } from '../../dist/core/percentChange.js';
import { changeBp } from '../../dist/core/dashboards/compare.js';

test('no percentage against zero, the other sign, or less than a tenth of the figure', () => {
  const cases = [
    // value, base, said in percent
    [18_735_560, 334_360, false], // 187'355.60 after 3'343.60: «+5503.4 %» said nothing
    [-18_735_560, -334_360, false],
    [500, 0, false],
    [0, 0, false],
    [500, -400, false],
    [-500, 400, false],
    [1000, 100, true], // exactly a tenth
    [1001, 100, false],
    [100, 1000, true],
    [0, 1000, true], // down to nothing is -100 %
    [-90, -100, true],
  ];
  for (const [value, base, said] of cases) {
    assert.equal(comparesInPercent(value, base), said, `${value} against ${base}`);
    assert.equal(changeBp(value, base) !== null, said, `changeBp ${value} against ${base}`);
  }
  assert.equal(changeBp(1000, 100), 90_000);
  assert.equal(changeBp(0, 1000), -10_000);
  assert.equal(changeBp(-90, -100), 1000);
});
