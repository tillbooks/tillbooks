import { describe, expect, it } from 'vitest';
import { fillColumns } from './fillColumns';

describe('fillColumns (class j shared rule)', () => {
  it('gives the one text column minmax(min, 1fr) and every other column max-content', () => {
    expect(fillColumns(4, 1)).toBe('max-content minmax(16ch, 1fr) max-content max-content');
    expect(fillColumns(3, 0, '20ch')).toBe('minmax(20ch, 1fr) max-content max-content');
    expect(fillColumns(1, 0)).toBe('minmax(16ch, 1fr)');
  });

  it('refuses a template without a valid fill column', () => {
    expect(() => fillColumns(0, 0)).toThrow(RangeError);
    expect(() => fillColumns(3, 3)).toThrow(RangeError);
    expect(() => fillColumns(2, -1)).toThrow(RangeError);
  });
});
