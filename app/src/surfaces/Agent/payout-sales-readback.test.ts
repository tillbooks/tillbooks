/** D358: an agent's proposed year close says in words what waits for its payout, so the person approves what they read. SYNTHETIC BY CONSTRUCTION. */
import { describe, expect, it } from 'vitest';

import { argumentRows } from './vorschlagDetails';

const words: Record<string, string> = { 'agent.field.payoutSalesSeen': 'Warten auf Auszahlung', 'checklists.seal.sales': '{count} Verkäufe über {amount}.', 'checklists.seal.othersOne': '1 Gebühr über {amount}.' };
const t = (key: string, vars: Record<string, string | number> = {}): string => (words[key] ?? key).replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));

describe('D358: a proposed year close reads what waits for its payout', () => {
  it('one row, in words, with both sums', () => {
    const rows = argumentRows(t, 'de-CH', { year: '2026', payoutSalesSeen: { events: 3, amountMinor: 8000, others: 1, othersAmountMinor: -250 } });
    expect(rows.filter((r) => r.key.startsWith('payoutSalesSeen')).map((r) => [r.label, r.value])).toEqual([['Warten auf Auszahlung', '3 Verkäufe über CHF 80.00. 1 Gebühr über CHF -2.50.']]);
  });
});
