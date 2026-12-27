/** The day the dialog «Ab wann gilt das?» proposes (A05 US-A05.9): the start whose notice to the ESTV still runs (60 days). */
import { expect, it } from 'vitest';

import { proposedStart } from './MethodDayDialog';

const STARTS = ['2026-01-01', '2027-01-01', '2028-01-01'];

it.each([
  ['2026-12-24', '2027-01-01'],
  ['2027-01-01', '2027-01-01'],
  ['2027-01-04', '2027-01-01'],
  ['2027-03-02', '2027-01-01'],
  ['2027-03-03', '2028-01-01'],
])('on %s it proposes %s', (today, day) => {
  expect(proposedStart(STARTS, today)).toBe(day);
});

// Ninth look of the critic: 60 days after 1 January is 2 March, in a leap year 1 March.
it.each([
  ['2028-01-01', '2028-01-01'],
  ['2028-03-01', '2028-01-01'],
  ['2028-03-02', '2029-01-01'],
  ['2027-12-31', '2028-01-01'],
])('around a leap year, on %s it proposes %s', (today, day) => {
  expect(proposedStart(['2027-01-01', '2028-01-01', '2029-01-01'], today)).toBe(day);
});

it('proposes a start that is there: the next one once this year is filed, the last one when all lie behind, none without any', () => {
  expect(proposedStart(['2028-01-01'], '2027-01-20')).toBe('2028-01-01');
  expect(proposedStart(['2025-01-01'], '2027-06-01')).toBe('2025-01-01');
  expect(proposedStart([], '2027-01-04')).toBe('');
});
