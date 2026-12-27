import { describe, expect, it } from 'vitest';
import { payrollModeOf } from './payrollMode';

const catalog = (value: unknown) => ({ settings: [{ key: 'payroll.mode', value }] }) as never;

describe('payrollModeOf (D282 li-mode)', () => {
  it('keeps the handoff default while the settings answer is not in', () => {
    expect(payrollModeOf(null)).toBe('handoff');
  });
  it('reads off and inhouse, and falls back to handoff on anything else', () => {
    expect(payrollModeOf(catalog('off'))).toBe('off');
    expect(payrollModeOf(catalog('inhouse'))).toBe('inhouse');
    expect(payrollModeOf(catalog('handoff'))).toBe('handoff');
    expect(payrollModeOf(catalog('weird'))).toBe('handoff');
  });
});
