import { describe, expect, it } from 'vitest';

import { formatRatePct, ratePctProblem, ratePctToBp } from './model';

describe('ratePctToBp', () => {
  it.each([
    ['2.6', 260],
    ['3.8', 380],
    ['8.1', 810],
    ['8,1', 810],
    [' 8.1 % ', 810],
    ['7.7', 770],
    ['8.2', 820],
    ['8.35', 835],
    ['0.1', 10],
    ['0', 0],
    ['100', 10000],
  ])('%j is %i basis points', (typed, bp) => {
    expect(ratePctToBp(typed)).toBe(bp);
  });

  it.each(['', '810', '100.01', '-1', '+8', '8.125', '8.', '.5', '8 1', '8.1.1', '1e1', 'abc', '%'])('%j is no rate', (typed) => {
    expect(ratePctToBp(typed)).toBeNull();
  });

  it('reads back every rate it writes, to the basis point', () => {
    for (let bp = 0; bp <= 10000; bp += 1) expect(ratePctToBp(formatRatePct(bp))).toBe(bp);
  });
});

describe('ratePctProblem', () => {
  it.each([
    ['8.1', null],
    ['100', null],
    ['8.111', 'decimals'],
    ['8,125 %', 'decimals'],
    ['0.0001', 'decimals'],
    ['810', 'range'],
    ['100.001', 'range'],
    ['810.125', 'range'],
    ['8.', 'range'],
    ['-8.111', 'range'],
    ['acht', 'range'],
  ])('%j: %s', (typed, problem) => {
    expect(ratePctProblem(typed)).toBe(problem);
  });
});
