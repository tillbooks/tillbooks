// @ts-nocheck
/**
 * D234 W0, B04 US-B04.8 (row use-mandate-period): each Mandat line carries its own Leistungsdatum. The fee line
 * takes the period's LAST day, each over-cap line its time entry's own day, and the VAT pre-check resolves on
 * that same day, so a December 2023 period billed later is priced at 7.7%, not at January 2024's 8.1%.
 * Synthetic book (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { w0World, mandat, approvedEntry, issueAndLines, linesOf } from './w0-support.mjs';
import { periodLastDay } from '../../dist/core/retainers/periods.js';

test('periodLastDay: month ends, a leap February, quarter ends', () => {
  assert.equal(periodLastDay('monthly', '2023-12'), '2023-12-31');
  assert.equal(periodLastDay('monthly', '2024-02'), '2024-02-29');
  assert.equal(periodLastDay('monthly', '2026-06'), '2026-06-30');
  assert.equal(periodLastDay('quarterly', '2026-Q2'), '2026-06-30');
  assert.equal(periodLastDay('quarterly', '2025-Q4'), '2025-12-31');
});

test('a December 2023 period prices 7.7%: the fee on 31.12.2023, each overage line on its entry day', () => {
  const w = w0World({ tag: 'sd1' });
  const id = mandat(w, { startsOn: '2023-12-01', feeRappen: 100000, includedHours: 1 });
  approvedEntry(w, 60, '2023-12-05');
  approvedEntry(w, 120, '2023-12-20');
  const gen = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2023-12', idempotencyKey: 'sd1-g' });
  assert.equal(gen.ok, true, JSON.stringify(gen));
  const lines = linesOf(w, gen.invoiceId);
  assert.equal(lines[0].supply_date, '2023-12-31', 'the fee carries the period end');
  assert.deepEqual(lines.slice(1).map((l) => l.supply_date), ['2023-12-20'], 'the over-cap line carries its entry day');
  const posted = issueAndLines(w, gen.invoiceId, 'sd1-i');
  const vat = posted.filter((r) => r.number === '2200').reduce((s, r) => s + r.credit, 0);
  const base = lines.reduce((s, l) => s + l.unit_price_minor, 0);
  assert.equal(vat, Math.round((base * 77) / 1000), `7.7% of ${base}`);
});

test('an empty period still carries its last day on the fee line', () => {
  const w = w0World({ tag: 'sd2' });
  const id = mandat(w);
  const gen = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'sd2-g' });
  assert.equal(gen.ok, true, JSON.stringify(gen));
  assert.deepEqual(linesOf(w, gen.invoiceId).map((l) => l.supply_date), ['2026-06-30']);
});
