/**
 * US-A12.37 beside US-A12.39: a period the run refused because the VAT rate changes inside it is named at the year end. Invented figures.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { call, on, serie, setSetting, tick, world } from './w2-support.mjs';

test('a period over a change of the rate stands under skipped with its reason, in advance and in arrears', () => {
  for (const timing of ['advance', 'arrears']) {
    const w = world(`rate-${timing}`, { registered: true });
    setSetting(w, 'recurring.year_end_accrual', 'propose');
    setSetting(w, 'recurring.line_service_period', 'from_to');
    const s = serie(w, { anchorDate: '2023-07-01', interval: 'yearly', billingTiming: timing, autoIssue: true, lines: [{ description: 'Wartung', unitPriceMinor: 120000, taxCode: 'UST81' }] }, on(w, '2023-07-01'));
    tick(w, timing === 'advance' ? '2023-07-01' : '2024-12-20');
    const answer = call(on(w, '2024-01-20'), 'recurring_year_end_accruals', { workspaceId: w.workspaceId, closingDate: '2023-12-31' });
    assert.deepEqual([answer.proposals, answer.skipped], [[], [{ source: 'serie', id: s.id, periodKey: '2023-07-01', reason: 'period_spans_rate_change' }]], timing);
  }
});
