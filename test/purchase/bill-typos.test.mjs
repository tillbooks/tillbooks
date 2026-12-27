/**
 * D340 (bills-typo, US-A17.29; errors 6 and 12 of ERP-ERRORS-2312): a date or a rate that looks mistyped is NAMED on
 * the answer and on the draft, and nothing about the bill changes. The work day of these books is 19.07.2026.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createVendorBill, recordExpense, updateVendorBillDraft, getVendorBill, listVendorBills, postVendorBill } from '../../dist/core/purchase/index.js';
import { unusualValuesOf } from '../../dist/core/purchase/billTypoRules.js';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { setup, addVendor, billInput, seedRate } from './support.mjs';

const RULE = { billDate: '2026-07-01', dueDate: '2026-07-31', supplyDate: null, receivedDate: null, fxRate: null, tableRate: null, today: '2026-07-19', days: 365, ratePercent: 10 };
const reasons = (list) => (list ?? []).map((u) => `${u.field}:${u.reason}`);

function world({ check = 'warn', ...settings } = {}) {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Seilerei Morgentau GmbH');
  for (const [key, value] of Object.entries({ 'bills.typo_check': check, ...settings })) {
    const r = settingsSet(t.ctx, { key, value, idempotencyKey: `s-${key}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  return { ...t, vendor };
}

test('the rule: the borders are inclusive, one step beyond is named', () => {
  assert.deepEqual(unusualValuesOf(RULE), []);
  assert.deepEqual(unusualValuesOf({ ...RULE, billDate: '2026-07-19' }), []);
  assert.deepEqual(reasons(unusualValuesOf({ ...RULE, billDate: '2026-07-20' })), ['billDate:in_future']);
  assert.deepEqual(unusualValuesOf({ ...RULE, billDate: '2025-07-19' }).filter((u) => u.field === 'billDate'), []);
  assert.deepEqual(reasons(unusualValuesOf({ ...RULE, billDate: '2025-07-18', dueDate: null })), ['billDate:long_ago']);
  assert.deepEqual(unusualValuesOf({ ...RULE, dueDate: '2026-07-01' }), []);
  assert.deepEqual(reasons(unusualValuesOf({ ...RULE, dueDate: '2026-06-30' })), ['dueDate:before_bill_date']);
  assert.deepEqual(unusualValuesOf({ ...RULE, dueDate: '2027-07-01' }), []);
  assert.deepEqual(reasons(unusualValuesOf({ ...RULE, dueDate: '2027-07-02' })), ['dueDate:far_from_bill_date']);
  assert.deepEqual(reasons(unusualValuesOf({ ...RULE, supplyDate: '2062-07-01' })), ['supplyDate:far_from_bill_date']);
  assert.deepEqual(reasons(unusualValuesOf({ ...RULE, supplyDate: '2020-07-01' })), ['supplyDate:far_from_bill_date']);
  assert.deepEqual(reasons(unusualValuesOf({ ...RULE, receivedDate: '2026-07-20' })), ['receivedDate:in_future']);
});

test('the rule: a rate ten per cent off passes, a hair more is named, both ways, with no rounding', () => {
  const at = (fxRate) => reasons(unusualValuesOf({ ...RULE, fxRate, tableRate: '0.94' }));
  assert.deepEqual(at('1.034'), []);
  assert.deepEqual(at('0.846'), []);
  assert.deepEqual(at('1.034000000001'), ['fxRate:far_from_table_rate']);
  assert.deepEqual(at('0.845999999999'), ['fxRate:far_from_table_rate']);
  assert.deepEqual(at('9.4'), ['fxRate:far_from_table_rate']);
  assert.deepEqual(reasons(unusualValuesOf({ ...RULE, fxRate: '9.4', tableRate: null })), []);
});

test('off is the default and says nothing, on no door', () => {
  const t = setup();
  const vendor = addVendor(t.ctx, 'Seilerei Morgentau GmbH');
  const made = createVendorBill(t.ctx, billInput(t, vendor, { billDate: '2027-09-01', dueDate: '2025-10-01' }));
  assert.equal(made.ok, true);
  assert.equal('unusualValues' in made, false);
  assert.equal('unusualValues' in made.vendorBill, false);
});

test('error 12: a bill a year ahead and one due before its date are recorded and named', () => {
  const t = world();
  const ahead = createVendorBill(t.ctx, billInput(t, t.vendor, { billDate: '2027-09-01', dueDate: '2027-10-01' }));
  assert.equal(ahead.ok, true);
  assert.deepEqual(reasons(ahead.unusualValues), ['billDate:in_future']);
  const early = recordExpense(t.ctx, billInput(t, t.vendor, { dueDate: '2025-10-01', amountMinor: 32430 }));
  assert.equal(early.ok, true);
  assert.deepEqual(early.unusualValues, [{ field: 'dueDate', reason: 'before_bill_date', value: '2025-10-01', comparedWith: '2026-07-01' }]);
});

test('error 6: a rate ten times the one on file is named; the draft, the list and the figures stay as typed', () => {
  const t = world();
  seedRate(t.ctx, { currency: 'EUR', rate: '0.94', asOf: '2026-07-01' });
  const made = createVendorBill(t.ctx, billInput(t, t.vendor, { currency: 'EUR', amountMinor: 37000, fxRate: '9.4' }));
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.deepEqual(reasons(made.unusualValues), ['fxRate:far_from_table_rate']);
  assert.equal(Number(made.unusualValues[0].comparedWith), 0.94);
  assert.equal(made.vendorBill.fxRate, '9.4');
  const id = made.vendorBillId;
  assert.deepEqual(getVendorBill(t.ctx, { vendorBillId: id }).vendorBill.unusualValues, made.unusualValues);
  assert.deepEqual(listVendorBills(t.ctx, {}).bills.find((b) => b.id === id).unusualValues, made.unusualValues);
  const fixed = updateVendorBillDraft(t.ctx, { vendorBillId: id, fxRate: '0.94', idempotencyKey: 'fix' });
  assert.equal(fixed.ok, true, JSON.stringify(fixed));
  assert.equal('unusualValues' in fixed, false);
  assert.equal('unusualValues' in fixed.vendorBill, false);
});

test('no rate on file is no comparison, and a posted bill is no longer marked', () => {
  const t = world();
  const made = createVendorBill(t.ctx, billInput(t, t.vendor, { currency: 'EUR', amountMinor: 37000, fxRate: '9.4', dueDate: '2026-06-01' }));
  assert.deepEqual(reasons(made.unusualValues), ['dueDate:before_bill_date']);
  assert.equal(postVendorBill(t.ctx, { vendorBillId: made.vendorBillId, idempotencyKey: 'p' }).ok, true);
  assert.equal('unusualValues' in getVendorBill(t.ctx, { vendorBillId: made.vendorBillId }).vendorBill, false);
});

test('the two limits are settings', () => {
  const t = world({ 'bills.typo_days': 10, 'bills.typo_rate_percent': 1 });
  seedRate(t.ctx, { currency: 'EUR', rate: '0.94', asOf: '2026-07-01' });
  const made = createVendorBill(t.ctx, billInput(t, t.vendor, { currency: 'EUR', amountMinor: 37000, fxRate: '0.96' }));
  assert.deepEqual(reasons(made.unusualValues), ['billDate:long_ago', 'dueDate:far_from_bill_date', 'fxRate:far_from_table_rate']);
});
