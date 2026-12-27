import { describe, expect, it } from 'vitest';
import { accountNamer } from './accountNames';

describe('where an account shows its name', () => {
  it('once: the first time in this list, and a new list starts anew', () => {
    const shows = accountNamer('once');
    expect([shows('1020'), shows('6000'), shows('1020')]).toEqual([true, true, false]);
    expect(accountNamer('once')('1020')).toBe(true);
  });
  it('number: never; always: every time', () => {
    const never = accountNamer('number');
    const always = accountNamer('always');
    expect([never('1020'), never('1020'), always('1020'), always('1020')]).toEqual([false, false, true, true]);
  });
});
