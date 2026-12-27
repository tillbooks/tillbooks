/** D342 (bills-fee): the charge our own bank takes for paying a supplier books with the payment, and settles nothing. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput, payablesBalance, accountBalance, seedRate } from './support.mjs';
import { createVendorBill, postVendorBill, getVendorBill } from '../../dist/core/purchase/index.js';
import { recordPayment, previewPayment, reversePayment, allocatePayment, getPayment } from '../../dist/core/payments/index.js';
import { settingsSet } from '../../dist/core/settings/settings.js';

const must = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
const n = (t, table) => t.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
function world(on = true) {
  const t = setup();
  const vendorId = addVendor(t.ctx, 'Muster Seile AG', 'v');
  if (on) must(settingsSet(t.ctx, { key: 'payments.supplier_bank_charge', value: 'book', idempotencyKey: 'on' }));
  const bill = (key, extra = {}) => {
    const id = must(createVendorBill(t.ctx, billInput(t, vendorId, { vendorReference: key, idempotencyKey: `c-${key}`, ...extra }))).vendorBillId;
    must(postVendorBill(t.ctx, { vendorBillId: id, idempotencyKey: `p-${key}` }));
    return id;
  };
  const pay = (id, amountMinor, alloc, extra = {}) => ({
    intent: 'post_payment', direction: 'outgoing', date: '2026-07-19', amountMinor, bankAccountId: t.acc('1020'),
    allocations: [{ vendorBillId: id, ...alloc }], idempotencyKey: `pay-${id}`, ...extra,
  });
  return { ...t, bill, pay };
}
const legs = (t, entryId) =>
  Object.fromEntries(t.store.db.prepare('SELECT a.number, SUM(l.debit_minor - l.credit_minor) AS net FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? GROUP BY a.number').all(entryId).map((r) => [r.number, r.net]));
const entryOf = (t, paymentId) => t.store.db.prepare('SELECT journal_entry_id AS e FROM payment WHERE id = ?').get(paymentId).e;
const FEE = (t) => (t.store.db.prepare("SELECT 1 FROM account WHERE number = '6940'").get() ? '6940' : '6900');

test('off (default): a charge is refused by the setting, nothing is written; a payment without one is as it was', () => {
  const t = world(false);
  const id = t.bill('a');
  const [e, p] = [n(t, 'journal_entry'), n(t, 'payment')];
  const r = recordPayment(t.ctx, t.pay(id, 108600, { amountMinor: 108100, bankChargeMinor: 500 }));
  assert.deepEqual([r.error, r.setting], ['bank_charge_off', 'payments.supplier_bank_charge']);
  assert.deepEqual([n(t, 'journal_entry'), n(t, 'payment')], [e, p]);
  const plain = must(recordPayment(t.ctx, t.pay(id, 108100, { amountMinor: 108100 })));
  assert.deepEqual(legs(t, entryOf(t, plain.paymentId)), { 1020: -108100, 2000: 108100 });
  assert.equal('bankChargeMinor' in getPayment(t.ctx, { paymentId: plain.paymentId }).payment.allocations[0], false);
});

test('book: bank takes bill plus charge, 2000 the bill, the fee account the charge without VAT; the bill is paid by what the supplier got', () => {
  const t = world();
  const id = t.bill('a');
  const input = t.pay(id, 108600, { amountMinor: 108100, bankChargeMinor: 500 });
  const seen = must(previewPayment(t.ctx, input));
  assert.deepEqual([seen.balanced, seen.error, seen.remainderMinor, seen.rows[0].bankChargeMinor, seen.rows[0].settlementMinor], [true, null, 0, 500, 108100]);
  const r = must(recordPayment(t.ctx, input));
  const entry = entryOf(t, r.paymentId);
  assert.deepEqual(legs(t, entry), { 1020: -108600, 2000: 108100, [FEE(t)]: 500 });
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL').get(entry).n, 0);
  const bill = getVendorBill(t.ctx, { vendorBillId: id });
  assert.deepEqual([bill.vendorBill.openMinor, bill.vendorBill.displayStatus, bill.payments[0].amountMinor, bill.payments[0].bankChargeMinor], [0, 'paid', 108100, 500]);
  assert.equal(payablesBalance(t.store, t.workspaceId), 0);
  // The same act twice is one act; a storno takes the charge back with the payment.
  const before = n(t, 'journal_entry');
  assert.equal(must(recordPayment(t.ctx, input)).paymentId, r.paymentId);
  assert.equal(n(t, 'journal_entry'), before);
  must(reversePayment(t.ctx, { intent: 'reverse_payment', paymentId: r.paymentId, idempotencyKey: 'rev' }));
  assert.equal(accountBalance(t.store, t.workspaceId, FEE(t)), 0);
  assert.equal(accountBalance(t.store, t.workspaceId, '1020'), 0);
  assert.equal(payablesBalance(t.store, t.workspaceId), 108100);
});

test('the cash must hold the charge: too little is refused, too much stays on account; two bills carry their own', () => {
  const t = world();
  const [a, b] = [t.bill('a'), t.bill('b')];
  const short = recordPayment(t.ctx, t.pay(a, 108100, { amountMinor: 108100, bankChargeMinor: 500 }));
  assert.equal(short.ok, false);
  assert.equal(n(t, 'payment'), 0);
  const r = must(recordPayment(t.ctx, { ...t.pay(a, 220000, {}), allocations: [{ vendorBillId: a, amountMinor: 108100, bankChargeMinor: 500 }, { vendorBillId: b, amountMinor: 108100, bankChargeMinor: 300 }], onAccountMinor: 3000 }));
  assert.deepEqual(legs(t, entryOf(t, r.paymentId)), { 1020: -220000, 2000: 219200, [FEE(t)]: 800 });
  assert.equal(must(getPayment(t.ctx, { paymentId: r.paymentId })).payment.onAccountMinor, 3000);
});

test('with a Skonto and with a part payment the bill counts only what the supplier got', () => {
  const t = world();
  const id = t.bill('a');
  must(recordPayment(t.ctx, t.pay(id, 50500, { amountMinor: 50000, bankChargeMinor: 500 })));
  assert.equal(getVendorBill(t.ctx, { vendorBillId: id }).vendorBill.openMinor, 58100);
  const other = t.bill('b');
  const r = recordPayment(t.ctx, t.pay(other, 106438, { amountMinor: 105938, skontoMinor: 2000, bankChargeMinor: 500 }));
  must(r);
  const l = legs(t, entryOf(t, r.paymentId));
  assert.deepEqual([l['2000'], l['1020'], l[FEE(t)], l['1170']], [108100, -106438, 500, -162]);
});

test('a euro bill: paid in euro the charge books at the day\'s rate; paid in francs the cash is stated with it', () => {
  const t = world();
  seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-07-01' });
  const id = t.bill('a', { currency: 'EUR', amountMinor: 100000, taxCode: 'none' });
  seedRate(t.ctx, { currency: 'EUR', rate: '0.90', asOf: '2026-07-19' });
  const r = must(recordPayment(t.ctx, t.pay(id, 100700, { amountMinor: 100000, bankChargeMinor: 700 }, { currency: 'EUR' })));
  const l = legs(t, entryOf(t, r.paymentId));
  assert.deepEqual([l['1020'], l['2000'], l[FEE(t)], l['4906']], [-90630, 95000, 630, -5000]);
  const b = t.bill('b', { currency: 'EUR', amountMinor: 100000, taxCode: 'none' });
  assert.equal(recordPayment(t.ctx, t.pay(b, 90700, { amountMinor: 100000, bankChargeMinor: 700 })).error, 'needs_payment_amount');
  const chf = must(recordPayment(t.ctx, t.pay(b, 90700, { amountMinor: 100000, bankChargeMinor: 700, paymentAmountMinor: 90700 })));
  const m = legs(t, entryOf(t, chf.paymentId));
  assert.deepEqual([m['1020'], m[FEE(t)]], [-90700, 700]);
  assert.equal(m['2000'] + (m['4906'] ?? 0), 90000);
});

test('only beside a supplier bill we pay: a refund, a parked credit and a malformed charge are refused', () => {
  const t = world();
  const id = t.bill('a');
  for (const bad of [-1, 1.5, '5']) assert.equal(recordPayment(t.ctx, t.pay(id, 108600, { amountMinor: 108100, bankChargeMinor: bad })).field, 'allocations[0].bankChargeMinor');
  assert.equal(recordPayment(t.ctx, t.pay(id, 108600, { amountMinor: 108100, bankChargeMinor: 500 }, { direction: 'incoming' })).ok, false);
  const parked = must(recordPayment(t.ctx, { intent: 'post_payment', direction: 'outgoing', date: '2026-07-19', amountMinor: 200000, bankAccountId: t.acc('1020'), counterpartyId: t.store.db.prepare('SELECT contact_id AS c FROM vendor_bill WHERE id = ?').get(id).c, counterpartyKind: 'supplier', onAccountMinor: 200000, idempotencyKey: 'park' }));
  const r = allocatePayment(t.ctx, { paymentId: parked.paymentId, allocations: [{ vendorBillId: id, amountMinor: 108100, bankChargeMinor: 500 }], intent: 'allocate_payment', idempotencyKey: 'al' });
  assert.equal(r.reason, 'fee_belongs_to_record_payment', JSON.stringify(r));
});

test('the cash must be more than the charge, also when the bill is in euro and the account in francs', () => {
  const t = world();
  seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-07-01' });
  const id = t.bill('a', { currency: 'EUR', amountMinor: 100000, taxCode: 'none' });
  const [e, p] = [n(t, 'journal_entry'), n(t, 'payment')];
  for (const cash of [700, 500]) {
    const r = recordPayment(t.ctx, t.pay(id, cash, { amountMinor: 100000, bankChargeMinor: 700, paymentAmountMinor: cash }));
    assert.deepEqual([r.error, r.field], ['invalid_input', 'allocations[0].paymentAmountMinor'], JSON.stringify(r));
  }
  assert.deepEqual([n(t, 'journal_entry'), n(t, 'payment')], [e, p]);
});
