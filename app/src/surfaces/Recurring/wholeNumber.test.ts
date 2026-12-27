import { describe, expect, it } from 'vitest';

import { unreadNumber } from './wholeNumber';

describe('the number fields of the Serie form', () => {
  it.each(['', '  ', '0', '12', ' 12 ', '012'])('«%s» can be read', (raw) => expect(unreadNumber({ dueDays: raw })).toBeNull());
  it.each(['12 x', 'x', '1.5', '12,0', '-1', '+1', '1e2', '0x10', "1'000", '99999999999999999999'])('«%s» is refused at its field', (raw) =>
    expect(unreadNumber({ maxOccurrences: '3', dueDays: raw })).toBe('dueDays'));
  it('names the first one, and a field that is not there is empty', () => expect(unreadNumber({ a: undefined, b: 'x', c: 'y' })).toBe('b'));
});
