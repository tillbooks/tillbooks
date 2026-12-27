/** The names of a run period in a business year that does not begin in January (W18, H04 US-H04.9). */
import { describe, expect, it } from 'vitest';

import { frequenciesOf, isRunPeriod, lastMonthOf, periodHolding, runPeriods, switchedTo } from './runPeriod';

describe('a run period and the business year', () => {
  it('names the year as the company does, and takes no other name', () => {
    expect([periodHolding('year', '2026-06', '07-01'), periodHolding('year', '2026-07', '07-01'), periodHolding('year', '2026-07', '01-01')]).toEqual(['2025/26', '2026/27', '2026']);
    expect([isRunPeriod('2026', '07-01'), isRunPeriod('2026/27', '07-01'), isRunPeriod('2026/28', '07-01'), isRunPeriod('2026/27', '01-01'), isRunPeriod('2026', '01-01')]).toEqual([false, true, false, false, true]);
    expect(lastMonthOf('2026/27', '07-01')).toBe('2027-06');
    expect(runPeriods('year', 2026, '07-01').slice(0, 2)).toEqual(['2028/29', '2027/28']);
    expect(runPeriods('year', 2097, '07-01')[0]).toBe('2099/00');
  });

  it('leaves out the quarter the closing date falls into, and goes to the one before it', () => {
    expect(runPeriods('quarter', 2026, '02-01').filter((p) => p.startsWith('2026'))).toEqual(['2026-Q4', '2026-Q3', '2026-Q2']);
    expect(isRunPeriod('2026-Q1', '02-01')).toBe(false);
    expect(periodHolding('quarter', '2026-02', '02-01')).toBe('2026-02');
    expect(switchedTo('quarter', '2026-02', '02-01')).toBe('2025-Q4');
    expect(switchedTo('month', '2026/27', '07-01')).toBe('2027-06');
    expect(switchedTo('year', '2027-06', '07-01')).toBe('2026/27');
  });

  it('offers months alone where the business year begins in the middle of one', () => {
    expect(frequenciesOf('07-15')).toEqual(['month']);
    expect(periodHolding('year', '2026-07', '07-15')).toBe('2026-07');
    expect(isRunPeriod('2026', '07-15')).toBe(false);
  });
});
