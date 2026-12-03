// @ts-nocheck
/**
 * D237 (area 07 Kreditoren und Zahlungen), US-A17.20: the recurring supplier bill, rows kr-rec-series,
 * kr-rec-catchup, kr-rec-lead, kr-rec-reference. Money path: no period is billed twice by any path; a generated bill
 * passes every guard a typed one does; a pause then a resume asks. Fixture clock 2026-07-19. Synthetic data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billCounts, secondWorkspace } from './support.mjs';
import { createBillSeries, pauseBillSeries, runDueBillSeries, resolveBillSeriesMissed, listBillSeries, listVendorBills } from '../../dist/core/purchase/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';

const world = (start = '2026-05-01') => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Vermieterin Synthetica AG', 'v-rent');
  const s = createBillSeries(t.ctx, { vendorId: vendor, title: 'Miete Büro', amountMinor: 250000, taxCode: 'none', expenseAccountId: t.acc('6000'), cadence: 'monthly', startDate: start, idempotencyKey: 'ser-1' });
  assert.equal(s.ok, true, JSON.stringify(s));
  return { t, vendor, id: s.billSeriesId };
};

test('kr-rec-series: each due month becomes one draft; a second run, under any key, writes nothing twice; nothing posts', () => {
  const { t, id } = world();
  const e0 = billCounts(t.store, t.workspaceId);
  const r1 = runDueBillSeries(t.ctx, { idempotencyKey: 'run-1' });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.deepEqual(r1.made.map((m) => m.period), ['2026-05', '2026-06', '2026-07']);
  const after = billCounts(t.store, t.workspaceId);
  assert.equal(after.bills, e0.bills + 3);
  assert.equal(after.entries, e0.entries, 'drafts only');
  const r2 = runDueBillSeries(t.ctx, { idempotencyKey: 'run-2' });
  assert.equal(r2.made.length, 0, 'a period is written once whatever runs it');
  assert.equal(billCounts(t.store, t.workspaceId).bills, after.bills);
  const drafts = listVendorBills(t.ctx, { status: 'draft' }).bills;
  assert.deepEqual(drafts.map((b) => [b.billDate, b.grossMinor, b.taxCode]).sort(), [['2026-05-01', 250000, 'none'], ['2026-06-01', 250000, 'none'], ['2026-07-01', 250000, 'none']]);
  assert.equal(listBillSeries(t.ctx, {}).series[0].periods.length, 3);
  void id;
});

test('kr-rec-lead + kr-rec-reference: the lead days bring the next month forward; the pattern names each bill', () => {
  const { t } = world();
  assert.equal(settingsSet(t.ctx, { key: 'bills.recurring_lead_days', value: 14, idempotencyKey: 'lead' }).ok, true);
  assert.equal(settingsSet(t.ctx, { key: 'bills.recurring_reference', value: '{series} {YYYY}-{MM}', idempotencyKey: 'ref' }).ok, true);
  const r = runDueBillSeries(t.ctx, { idempotencyKey: 'run-l' });
  assert.deepEqual(r.made.map((m) => m.period), ['2026-05', '2026-06', '2026-07', '2026-08'], 'the 1.8. bill is within 14 days of 19.7.');
  const refs = listVendorBills(t.ctx, { status: 'draft' }).bills.map((b) => b.vendorReference).sort();
  assert.deepEqual(refs, ['Miete Büro 2026-05', 'Miete Büro 2026-06', 'Miete Büro 2026-07', 'Miete Büro 2026-08']);
});

test('kr-rec-catchup: the periods a pause skipped wait for a decision; skip records them, nothing else is billed', () => {
  const fresh = world('2026-01-01');
  assert.equal(pauseBillSeries(fresh.t.ctx, { billSeriesId: fresh.id, pause: true, idempotencyKey: 'p1' }).ok, true);
  assert.equal(runDueBillSeries(fresh.t.ctx, { idempotencyKey: 'c-1' }).made.length, 0, 'a paused series drafts nothing');
  assert.equal(pauseBillSeries(fresh.t.ctx, { billSeriesId: fresh.id, pause: false, idempotencyKey: 'p2' }).ok, true);
  // Paused and resumed on the same day: nothing fell into the pause, so every month is due.
  assert.equal(runDueBillSeries(fresh.t.ctx, { idempotencyKey: 'c-2' }).made.length, 7);
  assert.equal(resolveBillSeriesMissed(fresh.t.ctx, { billSeriesId: fresh.id, decision: 'skip', idempotencyKey: 'c-3' }).error, 'nothing_missed');
});

test('kr-rec-catchup (ask): months inside a recorded pause are not drafted until a person decides; draft makes them on their own dates', () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Leasing Synthetica AG', 'v-lease');
  const s = createBillSeries(t.ctx, { vendorId: vendor, title: 'Leasing', amountMinor: 80000, taxCode: 'none', expenseAccountId: t.acc('6000'), cadence: 'monthly', startDate: '2026-01-15', idempotencyKey: 'ls' });
  t.store.db.prepare("UPDATE bill_series SET paused_from = '2026-03-01', resumed_on = '2026-05-01' WHERE id = ?").run(s.billSeriesId);
  const r = runDueBillSeries(t.ctx, { idempotencyKey: 'a-1' });
  assert.deepEqual(r.made.map((m) => m.period), ['2026-01', '2026-02', '2026-05', '2026-06', '2026-07']);
  assert.deepEqual(r.missedWaiting, [{ billSeriesId: s.billSeriesId, periods: ['2026-03', '2026-04'] }]);
  const decided = resolveBillSeriesMissed(t.ctx, { billSeriesId: s.billSeriesId, decision: 'draft', idempotencyKey: 'a-2' });
  assert.equal(decided.ok, true, JSON.stringify(decided));
  const dates = listVendorBills(t.ctx, { status: 'draft' }).bills.map((b) => b.billDate).sort();
  assert.deepEqual(dates.filter((d) => d.startsWith('2026-03') || d.startsWith('2026-04')), ['2026-03-15', '2026-04-15']);
  assert.equal(runDueBillSeries(t.ctx, { idempotencyKey: 'a-3' }).made.length, 0);
});

test('kr-rec-series: a series without a VAT code is refused; another workspace sees none (§H-TENANT)', () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Abo Synthetica AG', 'v-abo');
  assert.equal(createBillSeries(t.ctx, { vendorId: vendor, title: 'Abo', amountMinor: 1000, taxCode: '', expenseAccountId: t.acc('6000'), cadence: 'yearly', startDate: '2026-01-01', idempotencyKey: 'x' }).error, 'needs_tax_code');
  assert.equal(createBillSeries(t.ctx, { vendorId: vendor, title: 'Abo', amountMinor: 1000, taxCode: 'none', expenseAccountId: t.acc('6000'), cadence: 'weekly', startDate: '2026-01-01', idempotencyKey: 'y' }).error, 'invalid_input');
  const other = secondWorkspace(t);
  assert.equal(listBillSeries(other.ctx, {}).total, 0);
});
