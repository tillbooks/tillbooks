/**
 * US-D00.14a (A13): a drafted expense whose lines leave the account or the VAT code to the item reads them on the card as
 * they would be booked, so the person approves what they see. SYNTHETIC BY CONSTRUCTION.
 */
import { describe, expect, it } from 'vitest';

import { parseDrafted } from './model';
import { readbackRows } from './vorschlagDetails';

const t = (key: string): string => (key === 'agent.field.accountId' ? 'Konto' : key);
const accounts = new Map([['acc_4400', '4400 Fremdleistungen'], ['acc_6500', '6500 Verwaltungsaufwand']]);
const body = (extra: Record<string, unknown>) => ({
  ok: true,
  actions: [{
    actionId: 'a1', actor: 'agent', actionTool: 'record_expense', status: 'pending', createdAt: '2026-07-16T08:00:00.000Z',
    payload: { vendorId: 'c1', lines: [{ itemId: 'i1', quantity: 2, unitPriceMinor: 5130 }, { itemId: 'i1', amountMinor: 1000, accountId: 'acc_6500', taxCode: 'VST-M' }] },
    ...extra,
  }],
});
const lineRows = (extra: Record<string, unknown>) => {
  const action = parseDrafted(body(extra))[0];
  if (action === undefined) throw new Error('no action');
  return readbackRows(t, 'de-CH', action, { accountNames: accounts }).filter((r) => r.key.startsWith('lines-')).map((r) => r.value.replace(/\u00a0/g, ' '));
};

describe('the card of a drafted expense (US-D00.14a)', () => {
  it('names the account and the code the item gives, beside the lines that state their own', () => {
    expect(lineRows({ filledLines: [{ position: 1, accountId: 'acc_4400', accountNumber: '4400', taxCode: 'VST-M26', amountMinor: 10260 }] })).toEqual([
      '4400 Fremdleistungen · CHF 102.60 · VST-M26',
      '6500 Verwaltungsaufwand · CHF 10.00 · VST-M',
    ]);
  });

  it('without filled lines it reads the payload as before', () => {
    expect(lineRows({})).toEqual(['6500 Verwaltungsaufwand · CHF 10.00 · VST-M']);
  });
});
