// D284 `approvals.threshold_rule`: the Studio asks for an order approval exactly where the engine does.
import { describe, expect, it } from 'vitest';
import { reachesPoThreshold } from './Purchasing';

describe('reachesPoThreshold', () => {
  it('asks at the threshold itself by default («ab»)', () => {
    expect(reachesPoThreshold(500000, { approvalThreshold: 500000 })).toBe(true);
    expect(reachesPoThreshold(499999, { approvalThreshold: 500000 })).toBe(false);
  });
  it('asks only above it under «über»', () => {
    expect(reachesPoThreshold(500000, { approvalThreshold: 500000, thresholdAbove: true })).toBe(false);
    expect(reachesPoThreshold(500001, { approvalThreshold: 500000, thresholdAbove: true })).toBe(true);
  });
  it('never asks without a threshold', () => {
    expect(reachesPoThreshold(10, { approvalThreshold: 0 })).toBe(false);
  });
});
