/** The keys of a credit note on its way: in this browser's storage once its draft has an id, what was typed never. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CreditIntent } from './creditIntent';

const KEY = 'till-credit-intent:ws_1';
const intent = (n: string, extra: Partial<CreditIntent> = {}): CreditIntent => ({ billId: 'bill_1', createKey: `c${n}`, postKey: `p${n}`, draftId: `d${n}`, ...extra });
const input = { correctsBillId: 'bill_1', amountMinor: 15000, creditDate: '2026-12-27', text: 'Nachlass' };
/** A page loaded anew (or another tab): nothing in memory, the same storage. */
const page = async () => {
  vi.resetModules();
  return import('./creditIntent');
};
const stored = () => JSON.parse(window.localStorage.getItem(KEY) ?? '[]') as unknown[];

beforeEach(() => window.localStorage.clear());
afterEach(() => window.localStorage.clear());

describe('the keys of a credit note', () => {
  it('a draft is found again by the next page, with its ids and without what was typed', async () => {
    (await page()).holdCredit('ws_1', intent('1', { input }));
    expect(stored()).toEqual([intent('1')]);
    const next = await page();
    expect(next.heldCredit('ws_1', 'bill_1')).toEqual(intent('1'));
    expect(next.heldCredit('ws_1', 'bill_2')).toBeNull();
    expect(next.heldCredit('ws_2', 'bill_1')).toBeNull();
  });

  it('without a draft yet it stays in the memory of its page', async () => {
    const here = await page();
    here.holdCredit('ws_1', intent('1', { draftId: null, input }));
    expect(stored()).toEqual([]);
    expect(here.heldCredit('ws_1', 'bill_1')).toEqual(intent('1', { draftId: null, input }));
    expect((await page()).heldCredit('ws_1', 'bill_1')).toBeNull();
  });

  it('settling one removes its own keys and no others, on the same bill too', async () => {
    const here = await page();
    here.holdCredit('ws_1', intent('1'));
    const other = await page();
    other.holdCredit('ws_1', intent('2'));
    expect(stored()).toEqual([intent('1'), intent('2')]);
    here.forgetCredit('ws_1', intent('1'));
    expect(stored()).toEqual([intent('2')]);
    expect(other.heldCredit('ws_1', 'bill_1')).toEqual(intent('2'));
    other.forgetCredit('ws_1', intent('2'));
    expect(window.localStorage.getItem(KEY)).toBeNull();
    expect(other.heldCredit('ws_1', 'bill_1')).toBeNull();
  });

  it('a value nobody wrote here is no credit note', async () => {
    window.localStorage.setItem(KEY, '[{"billId":"bill_1"},7]');
    expect((await page()).heldCredit('ws_1', 'bill_1')).toBeNull();
  });
});
