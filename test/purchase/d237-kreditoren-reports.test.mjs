// @ts-nocheck
/**
 * D237 (area 07 Kreditoren und Zahlungen), US-A17.23 to US-A17.25: the Kreditoren reads kr-rep-aging,
 * kr-rep-spend, kr-rep-statement, kr-rep-vorsteuer, kr-io-export and kr-agent-coding. Values asserted, not keys.
 * Fixtures are synthetic by construction. Fixture clock 2026-07-19.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput, secondWorkspace } from './support.mjs';
import {
  recordExpense,
  createVendorCredit,
  postVendorCredit,
  correctVendorBillVat,
  vendorAging,
  vendorSpend,
  vendorStatement,
  vendorVorsteuer,
  exportVendorBills,
  suggestVendorBillCoding,
} from '../../dist/core/purchase/index.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';

const world = () => {
  const t = setup();
  const a = addVendor(t.ctx, 'Synthetica Druck AG', 'v-a');
  const b = addVendor(t.ctx, 'Beispiel Reinigung GmbH', 'v-b');
  const b1 = recordExpense(t.ctx, billInput(t, a, { vendorReference: 'A-1', idempotencyKey: 'r-a1' }));
  const b2 = recordExpense(t.ctx, billInput(t, a, { vendorReference: 'A-2', billDate: '2026-06-01', dueDate: '2026-06-10', amountMinor: 54050, idempotencyKey: 'r-a2' }));
  const b3 = recordExpense(t.ctx, billInput(t, b, { vendorReference: 'B-1', expenseAccountId: t.acc('6570'), idempotencyKey: 'r-b1' }));
  for (const x of [b1, b2, b3]) assert.equal(x.ok, true, JSON.stringify(x));
  return { t, a, b, b1, b2, b3 };
};

test('kr-rep-aging: open bills per supplier in the buckets, not yet due on its own, the biggest first', () => {
  const { t, a, b } = world();
  const r = vendorAging(t.ctx, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.vendors.map((v) => [v.vendorId, v.totalMinor, v.notDueMinor, v.bills]), [[a, 162150, 108100, 2], [b, 108100, 108100, 1]]);
  assert.equal(r.totalMinor, 270250);
  assert.equal(r.vendors[0].buckets[r.bucketKeys[1]], 54050, 'the June bill is 39 days overdue');
});

test('kr-rep-spend: net and gross per supplier and month; a credit is subtracted in its month', () => {
  const { t, a, b1 } = world();
  const c = createVendorCredit(t.ctx, { correctsBillId: b1.vendorBillId, creditDate: '2026-07-15', amountMinor: 10810, idempotencyKey: 'sp-c' });
  assert.equal(postVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId, idempotencyKey: 'sp-p' }).ok, true);
  const r = vendorSpend(t.ctx, { from: '2026-06-01', to: '2026-07-31', vendorId: a });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.vendors.length, 1);
  assert.deepEqual(r.vendors[0].months, { '2026-06': { netMinor: 50000, grossMinor: 54050 }, '2026-07': { netMinor: 100000 - 10000, grossMinor: 108100 - 10810 } });
  assert.equal(vendorSpend(t.ctx, { from: '2026-08-01', to: '2026-07-01' }).error, 'invalid_input');
});

test('kr-rep-statement: the open items at a Stichtag, a payment after it still open, a future date refused', () => {
  const { t, a, b2 } = world();
  const paid = recordPayment(t.ctx, {
    direction: 'outgoing', date: '2026-07-18', amountMinor: 54050, bankAccountId: t.bankId,
    allocations: [{ vendorBillId: b2.vendorBillId, amountMinor: 54050 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'st-pay',
  });
  assert.equal(paid.ok, true, JSON.stringify(paid));
  const before = vendorStatement(t.ctx, { vendorId: a, asOf: '2026-07-10' });
  assert.deepEqual(before.items.map((i) => [i.reference, i.openMinor]), [['A-2', 54050], ['A-1', 108100]]);
  const now = vendorStatement(t.ctx, { vendorId: a });
  assert.deepEqual(now.items.map((i) => i.reference), ['A-1']);
  assert.deepEqual(now.balanceByCurrency, { CHF: 108100 });
  assert.equal(vendorStatement(t.ctx, { vendorId: a, asOf: '2026-12-31' }).error, 'invalid_input');
});

test('kr-rep-vorsteuer: the Vorsteuer per supplier and code off the journal, a corrected code included', () => {
  const { t, a, b, b3 } = world();
  assert.equal(correctVendorBillVat(t.ctx, { vendorBillId: b3.vendorBillId, taxCode: 'VST-M26', date: '2026-07-12', idempotencyKey: 'vs-c' }).ok, true);
  const r = vendorVorsteuer(t.ctx, { from: '2026-06-01', to: '2026-07-31' });
  assert.equal(r.ok, true, JSON.stringify(r));
  const byVendor = Object.fromEntries(r.vendors.map((v) => [v.vendorId, Object.fromEntries(v.codes.map((c) => [c.taxCode, c.taxMinor]))]));
  assert.deepEqual(byVendor[a], { 'VST-M': 8100 + 4050 });
  assert.deepEqual(byVendor[b], { 'VST-M': 0, 'VST-M26': 2739 });
});

test('kr-io-export: a locale-neutral CSV of bills and of payments; a header-only file when empty; §H-TENANT', () => {
  const { t } = world();
  const r = exportVendorBills(t.ctx, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  const lines = r.csv.trim().split('\n');
  assert.equal(lines[0].split(',')[0], 'id');
  assert.equal(lines.length, 4);
  assert.ok(lines.some((l) => l.includes(',108100,') && l.includes(',CHF,')), 'integers with the currency');
  assert.ok(!r.csv.includes("1'081"), 'never a formatted amount');
  const pays = exportVendorBills(t.ctx, { what: 'payments' });
  assert.equal(pays.rows, 0);
  assert.equal(pays.csv.trim().split('\n').length, 1, 'a header-only file');
  const other = secondWorkspace(t);
  assert.equal(exportVendorBills(other.ctx, {}).rows, 0);
});

test('kr-agent-coding: the last posted bill of a supplier proposes its account and code; none for a new supplier or when off', () => {
  const { t, b } = world();
  const s = suggestVendorBillCoding(t.ctx, { vendorId: b });
  assert.equal(s.ok, true);
  assert.equal(s.suggestion.expenseAccountNumber, '6570');
  assert.equal(s.suggestion.taxCode, 'VST-M');
  const fresh = addVendor(t.ctx, 'Neu AG', 'v-n');
  assert.equal(suggestVendorBillCoding(t.ctx, { vendorId: fresh }).suggestion, null);
  assert.equal(settingsSet(t.ctx, { key: 'bills.coding_suggest', value: 'off', idempotencyKey: 'cs-off' }).ok, true);
  assert.equal(suggestVendorBillCoding(t.ctx, { vendorId: b }).reason, 'off');
});
