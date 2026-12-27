import { describe, expect, it } from 'vitest';

import { rateText } from './rateText';

describe('a rate as it is shown', () => {
  it.each([['0.95', '0.9500'], ['1', '1.0000'], ['0.9412', '0.9412'], ['0.941234', '0.941234'], ['', ''], ['0,95', '0,95']])('%s: %s', (rate, shown) => {
    expect(rateText(rate)).toBe(shown);
  });
});
