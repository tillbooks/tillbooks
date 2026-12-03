// @ts-nocheck
/**
 * D234 W2, A12 US-A12.7 (row cyc-timing) and US-A12.6 (row use-period-text): a Serie in arrears bills the period
 * that just ended, on the first day of the next one, stamped with its own period, and a switch of timing on a
 * running Serie bills every period exactly once. The line names its period in words. Synthetic book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, on, setSetting, serie, tick, settled, linesOf, invoiceCount } from './w2-support.mjs';

test('a monthly arrears Serie run on 01.12.2026 stamps November and names it', () => {
  const w = world('ar1');
  const s = serie(w, { anchorDate: '2026-11-01', billingTiming: 'arrears' });
  assert.equal(s.billingTiming, 'arrears');
  assert.equal(tick(w, '2026-11-15').results.length, 0, 'November is not over yet');
  const first = tick(w, '2026-12-01');
  assert.equal(first.results.length, 1);
  assert.equal(first.results[0].periodKey, '2026-11-01');
  assert.equal(first.results[0].dueOn, '2026-12-01');
  const [line] = linesOf(w, first.results[0].documentId);
  assert.equal(line.supply_date, '2026-11-01', 'the Leistungsdatum is November (D72)');
  assert.equal(line.description, 'Gartenpflege, November 2026');
  assert.equal(line.unit_price_minor, 42000);
  // Idempotent: the same day again bills nothing.
  assert.equal(tick(w, '2026-12-01').results.length, 0);
  assert.equal(invoiceCount(w), 1);
});

test('a switch from advance to arrears and back bills each period exactly once', () => {
  const w = world('ar2');
  const s = serie(w, { anchorDate: '2026-07-01' });
  assert.equal(s.billingTiming, 'advance', 'the default keeps today');
  tick(w, '2026-08-16'); // July and August, in advance
  assert.equal(call(on(w, '2026-08-20'), 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: { billingTiming: 'arrears' } }).ok, true);
  assert.equal(tick(w, '2026-09-01').results.length, 0, 'September is billed when it has ended');
  tick(w, '2026-10-01'); // September, in arrears
  assert.equal(call(on(w, '2026-10-01'), 'update_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: s.id, patch: { billingTiming: 'advance' } }).ok, true);
  tick(w, '2026-10-02'); // October, in advance again
  const periods = settled(w, s.id).map((r) => r.period_key);
  assert.deepEqual(periods, ['2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01']);
  assert.equal(invoiceCount(w), 4);
});

test('a new Serie takes recurring.billing_timing; an invalid value refuses with the field', () => {
  const w = world('ar3');
  setSetting(w, 'recurring.billing_timing', 'arrears');
  assert.equal(serie(w).billingTiming, 'arrears');
  const bad = call(w.deps, 'create_recurring_schedule', {
    workspaceId: w.workspaceId, contactId: w.contactId, lines: [{ unitPriceMinor: 100 }], interval: 'monthly', anchorDate: '2026-07-01', billingTiming: 'later', idempotencyKey: 'ar3-bad',
  });
  assert.equal(bad.error, 'invalid_input');
  assert.equal(bad.field, 'billingTiming');
});

test('period words: a quarter, a year, a range, the placeholder, the contact language, and off', () => {
  const w = world('pt1');
  const q = serie(w, { interval: 'quarterly', anchorDate: '2026-07-01', lines: [{ description: 'Wartung', unitPriceMinor: 30000, taxCode: 'UST81' }] });
  const y = serie(w, { interval: 'yearly', anchorDate: '2026-01-01', lines: [{ description: 'Lizenz {Periode}', unitPriceMinor: 120000, taxCode: 'UST81' }] });
  const r = serie(w, { anchorDate: '2026-07-16', lines: [{ description: 'Hosting', unitPriceMinor: 5000, taxCode: 'UST81' }] });
  const res = tick(w, '2026-07-16');
  const text = (id) => linesOf(w, res.results.find((x) => x.scheduleId === id).documentId)[0].description;
  assert.equal(text(q.id), 'Wartung, 3. Quartal 2026');
  assert.equal(text(y.id), 'Lizenz 2026', 'the placeholder is filled in place, never doubled');
  assert.equal(text(r.id), 'Hosting, 16.07.2026 bis 15.08.2026');

  const w2 = world('pt2');
  assert.equal(call(w2.deps, 'update_contact', { workspaceId: w2.workspaceId, contactId: w2.contactId, patch: { lang: 'fr-CH' } }).ok, true);
  const f = serie(w2, { anchorDate: '2026-07-01' });
  const fr = tick(w2, '2026-07-16');
  assert.equal(linesOf(w2, fr.results.find((x) => x.scheduleId === f.id).documentId)[0].description, 'Gartenpflege, juillet 2026');

  const w3 = world('pt3');
  setSetting(w3, 'recurring.line_period_text', 'off');
  serie(w3, { anchorDate: '2026-07-01' });
  const off = tick(w3, '2026-07-16');
  assert.equal(linesOf(w3, off.results[0].documentId)[0].description, 'Gartenpflege');
});
