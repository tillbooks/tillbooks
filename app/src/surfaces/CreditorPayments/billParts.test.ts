/** D342 (bills-parts): what a run pays of a bill due in parts, by the engine's rule (`dueByDay` in `billDueReads.ts`). */
import { describe, it, expect } from 'vitest';

import { dueNowMinor, withParts, type PayableItem } from './model';

const item = (over: Partial<PayableItem> = {}) => ({ billId: 'vb_1', amountMinor: 70000, dueDate: '2026-07-01', currency: 'CHF', ...over }) as PayableItem;
const parts = [
  { dueDate: '2026-07-01', openMinor: 0 },
  { dueDate: '2026-08-01', openMinor: 30000 },
  { dueDate: '2026-09-01', openMinor: 40000 },
];

describe('the parts of a payable bill', () => {
  it('is due on its next open part and pays what is due by the day of the run', () => {
    const [bill, other] = withParts([item(), item({ billId: 'vb_2' })], [{ vendorBillId: 'vb_1', parts }]);
    expect([bill?.dueDate, other?.dueDate, other?.parts]).toEqual(['2026-08-01', '2026-07-01', undefined]);
    const pays = (day: string) => dueNowMinor(bill as PayableItem, day);
    expect([pays('2026-07-15'), pays('2026-08-01'), pays('2026-08-31'), pays('2026-09-01')]).toEqual([30000, 30000, 30000, 70000]);
    expect(dueNowMinor(other as PayableItem, '2026-07-15')).toBe(70000);
  });
});
