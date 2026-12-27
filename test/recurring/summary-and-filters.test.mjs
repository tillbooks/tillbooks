// @ts-nocheck
/**
 * D234 W3, A12 US-A12.36 (rep-monthly): `recurring_summary` returns what recurs each month, net, per customer and in
 * total, for active Serien and Mandate; and US-A12.33 (list-filter): `list_recurring_schedules` filters by interval,
 * nextRunBefore, lastOutcome and endsBefore, an unknown value refusing `invalid_input`. Synthetic book.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { call, world, serie, tick } from './w2-support.mjs';

test('US-A12.36: monthly, quarterly, yearly, every 2 months and weekly Serien plus a quarterly Mandat, per month', () => {
  const w = world('rs1');
  serie(w, { lines: [{ description: 'Pflege', unitPriceMinor: 42000 }] }); // 420.00 per month
  serie(w, { interval: 'quarterly', lines: [{ description: 'Quartal', unitPriceMinor: 30000 }] }); // 100.00
  serie(w, { interval: 'yearly', lines: [{ description: 'Jahr', unitPriceMinor: 120000 }] }); // 100.00
  serie(w, { intervalCount: 2, lines: [{ description: 'Zweimonatlich', unitPriceMinor: 10000, quantityMilli: 2000 }] }); // 2 x 100 / 2 = 100.00
  const paused = serie(w, { lines: [{ description: 'Pausiert', unitPriceMinor: 99900 }] });
  assert.equal(call(w.deps, 'pause_recurring_schedule', { workspaceId: w.workspaceId, scheduleId: paused.id }).ok, true);
  const m = call(w.deps, 'retainer_create', { workspaceId: w.workspaceId, contactId: w.contactId, period: 'quarterly', feeRappen: 60000, startsOn: '2026-07-01', idempotencyKey: 'rs1-m' });
  assert.equal(m.ok, true, JSON.stringify(m));
  const res = call(w.deps, 'recurring_summary', { workspaceId: w.workspaceId });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.serienMinor, 42000 + 10000 + 10000 + 10000);
  assert.equal(res.mandateMinor, 20000);
  assert.equal(res.totalMinor, 92000);
  assert.deepEqual(res.perCustomer.map((c) => [c.contactId, c.monthlyMinor]), [[w.contactId, 92000]]);
  assert.deepEqual(res.counts, { serien: 4, mandate: 1 });
  assert.deepEqual(res.otherCurrencies, []);
});

test('US-A12.36: an empty book answers CHF 0.00; a weekly Serie counts 52/12 per month', () => {
  const w = world('rs2');
  assert.equal(call(w.deps, 'recurring_summary', { workspaceId: w.workspaceId }).totalMinor, 0);
  // Weekly stays behind its form option in the Studio; the engine takes it. 120.00 a week = 520.00 a month.
  serie(w, { interval: 'weekly', lines: [{ description: 'Woche', unitPriceMinor: 12000 }] });
  assert.equal(call(w.deps, 'recurring_summary', { workspaceId: w.workspaceId }).totalMinor, 52000);
});

test('US-A12.33: the list filters by interval, next run, last outcome and end; an unknown value refuses', () => {
  const w = world('rs3');
  const monthly = serie(w, { anchorDate: '2026-07-01' });
  const yearly = serie(w, { interval: 'yearly', anchorDate: '2026-09-01', endDate: '2027-12-31' });
  tick(w, '2026-07-16');
  const list = (extra) => {
    const res = call(w.deps, 'list_recurring_schedules', { workspaceId: w.workspaceId, ...extra });
    assert.equal(res.ok, true, JSON.stringify(res));
    return res.schedules.map((s) => s.id).sort();
  };
  assert.deepEqual(list({ interval: 'yearly' }), [yearly.id]);
  assert.deepEqual(list({ nextRunBefore: '2026-08-15' }), [monthly.id], 'the monthly one runs on 01.08.2026');
  assert.deepEqual(list({ lastOutcome: 'drafted' }), [monthly.id]);
  assert.deepEqual(list({ endsBefore: '2028-01-01' }), [yearly.id]);
  for (const [field, value] of [['interval', 'fortnightly'], ['lastOutcome', 'paid'], ['nextRunBefore', '1.8.2026'], ['endsBefore', 'soon']]) {
    const res = call(w.deps, 'list_recurring_schedules', { workspaceId: w.workspaceId, [field]: value });
    assert.equal(res.error, 'invalid_input');
    assert.equal(res.field, field);
  }
});

// Review finding (24.11.2026): the verb is gated on read_sales; the Mandate are B04's, read under billing.read.
import { recurringSummary, recurringYearEndAccruals } from '../../dist/core/recurring/index.js';
import { w0World } from '../retainers/w0-support.mjs';

const withoutBillingRead = (ctx) => ({
  ...ctx,
  capabilities: { assert: (c) => (c === 'billing.read' ? { ok: false, error: 'permission_denied', capability: c } : { ok: true }) },
});

test('a seat without billing.read sees the Serien alone: no Mandat in the summary or the year-end proposal, and says so', () => {
  const w = w0World({ tag: 'rs4', at: '2027-01-05T09:00:00.000Z' });
  assert.equal(w.call('create_recurring_schedule', { contactId: w.contactId, lines: [{ description: 'Pflege', unitPriceMinor: 42000, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2027-02-01', idempotencyKey: 'rs4-s' }).ok, true);
  const m = w.call('retainer_create', { contactId: w.contactId, period: 'monthly', feeRappen: 150000, startsOn: '2026-12-01', taxCode: 'UST81', idempotencyKey: 'rs4-m' });
  assert.equal(m.ok, true, JSON.stringify(m));
  w.store.db.prepare("INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'recurring.year_end_accrual', '\"propose\"', '2027-01-05T09:00:00.000Z', 'owner')").run(w.workspaceId);

  const full = recurringSummary(w.ctx);
  assert.deepEqual([full.serienMinor, full.mandateMinor, full.mandateOmitted], [42000, 150000, false]);
  const sales = recurringSummary(withoutBillingRead(w.ctx));
  assert.deepEqual([sales.serienMinor, sales.mandateMinor, sales.totalMinor, sales.counts.mandate, sales.mandateOmitted], [42000, 0, 42000, 0, true]);
  assert.deepEqual(sales.perCustomer.map((c) => c.monthlyMinor), [42000], 'no Mandat fee in the customer row');

  const yeFull = recurringYearEndAccruals(w.ctx, { closingDate: '2026-12-31' });
  assert.equal(yeFull.proposals.filter((p) => p.source === 'mandat').length, 1);
  const yeSales = recurringYearEndAccruals(withoutBillingRead(w.ctx), { closingDate: '2026-12-31' });
  assert.deepEqual([yeSales.proposals.filter((p) => p.source === 'mandat').length, yeSales.mandateOmitted], [0, true]);
  // An accrual already made for the Mandat is not told to that seat either.
  const offer = yeFull.proposals.find((p) => p.source === 'mandat').accrualCreate;
  assert.equal(w.call('accrual_create', { ...offer }).ok, true);
  w.store.db.prepare("UPDATE retainer SET ends_on = '2026-11-30' WHERE workspace_id = ?").run(w.workspaceId);
  assert.deepEqual(recurringYearEndAccruals(w.ctx, { closingDate: '2026-12-31' }).unsupported.map((u) => u.reason), ['not_billed_here']);
  assert.deepEqual(recurringYearEndAccruals(withoutBillingRead(w.ctx), { closingDate: '2026-12-31' }).unsupported, []);
});
