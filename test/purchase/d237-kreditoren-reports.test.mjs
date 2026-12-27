// @ts-nocheck
/**
 * D237 (area 07 Kreditoren und Zahlungen), US-A17.23 to US-A17.25: the Kreditoren reads kr-rep-aging,
 * kr-rep-spend, kr-rep-statement, kr-rep-vorsteuer, kr-io-export and kr-agent-coding. Values asserted, not keys.
 * Fixtures are synthetic by construction. Fixture clock 2026-07-19.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput, payablesBalance, secondWorkspace, seedRate } from './support.mjs';
import {
  recordExpense,
  createVendorCredit,
  createSupplierPrepayment,
  applySupplierPrepayment,
  voidSupplierPrepayment,
  postVendorCredit,
  correctVendorBillVat,
  listVendorBills,
  vendorAging,
  vendorSpend,
  vendorStatement,
  vendorVorsteuer,
  exportVendorBills,
  suggestVendorBillCoding,
  voidVendorBill,
  createMigratedVendorBill,
  writeOffMigratedVendorBill,
  applyVendorCredit,
  releaseVendorCreditApplication,
} from '../../dist/core/purchase/index.js';
import { recordPayment, reversePayment, allocatePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { recordRefundNetting } from '../../dist/core/payments/payment.js';
import { createAccount } from '../../dist/core/accounts/index.js';
import { refundVendorCredit } from '../../dist/core/purchase/index.js';
import { postEntry, reverseEntry } from '../../dist/core/ledger/index.js';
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

test('bills-3: every open bill counts in exactly one column, and the columns add up across, down and to the list', () => {
  const { t, a, b } = world();
  // One day late (the first day of the first bucket), and due exactly on the Stichtag (not due yet).
  const late = recordExpense(t.ctx, billInput(t, b, { vendorReference: 'B-2', billDate: '2026-07-01', dueDate: '2026-07-18', amountMinor: 21620, idempotencyKey: 'r-b2' }));
  const today = recordExpense(t.ctx, billInput(t, b, { vendorReference: 'B-3', billDate: '2026-07-01', dueDate: '2026-07-19', amountMinor: 10810, idempotencyKey: 'r-b3' }));
  for (const x of [late, today]) assert.equal(x.ok, true, JSON.stringify(x));
  const r = vendorAging(t.ctx, {});
  assert.equal(r.ok, true, JSON.stringify(r));
  const [first, second, third, last] = r.bucketKeys;
  const byVendor = Object.fromEntries(r.vendors.map((v) => [v.vendorId, v]));
  assert.deepEqual([byVendor[a].notDueMinor, byVendor[a].buckets], [108100, { [first]: 0, [second]: 54050, [third]: 0, [last]: 0 }]);
  assert.deepEqual([byVendor[b].notDueMinor, byVendor[b].buckets], [108100 + 10810, { [first]: 21620, [second]: 0, [third]: 0, [last]: 0 }]);
  const sum = (c) => c.notDueMinor + Object.values(c.buckets).reduce((n, v) => n + v, 0);
  for (const v of r.vendors) assert.equal(sum(v), v.totalMinor, `the columns of ${v.vendorName} are not its total`);
  assert.deepEqual(r.columnTotals, { notDueMinor: 227010, buckets: { [first]: 21620, [second]: 54050, [third]: 0, [last]: 0 } });
  assert.equal(sum(r.columnTotals), r.totalMinor, 'the column totals are not the total');
  // The same bills, the same figures as the list and its tiles.
  const list = listVendorBills(t.ctx, {});
  assert.equal(r.totalMinor, list.baseTotalOpenMinor);
  assert.equal(r.columnTotals.notDueMinor, list.notDueMinor);
  assert.equal(r.totalMinor - r.columnTotals.notDueMinor, list.baseOverdueMinor);
  assert.equal(r.columnTotals.buckets[first], list.bucketTotals[first] - list.notDueMinor);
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

test('kr-rep-statement: a bill voided with a date before its payment is reversed stands at minus the payment, as 2000 does', () => {
  const t = setup();
  const vendorId = addVendor(t.ctx, 'Synthetica Druck AG', 'v-a');
  const { vendorBillId } = recordExpense(t.ctx, billInput(t, vendorId, { billDate: '2026-07-01', idempotencyKey: 'r' }));
  const paid = recordPayment(t.ctx, {
    direction: 'outgoing', date: '2026-07-05', amountMinor: 30000, bankAccountId: t.bankId,
    allocations: [{ vendorBillId, amountMinor: 30000 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'p',
  });
  assert.equal(reversePayment(t.ctx, { paymentId: paid.paymentId, date: '2026-07-15', intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'u' }).ok, true);
  assert.equal(voidVendorBill(t.ctx, { vendorBillId, date: '2026-07-10', reason: 'doppelt', idempotencyKey: 'x' }).ok, true);
  const on = (asOf) => vendorStatement(t.ctx, { vendorId, asOf }).items.map((i) => [i.kind, i.grossMinor, i.openMinor]);
  assert.deepEqual(on('2026-07-04'), [['bill', 108100, 108100]]);
  assert.deepEqual(on('2026-07-09'), [['bill', 108100, 78100]]);
  assert.deepEqual(on('2026-07-12'), [['bill', 0, -30000]]);
  assert.deepEqual(on('2026-07-15'), []);
  for (const asOf of ['2026-07-04', '2026-07-09', '2026-07-12', '2026-07-15']) {
    assert.equal(vendorStatement(t.ctx, { vendorId, asOf }).balanceByCurrency.CHF ?? 0, payablesBalance(t.store, t.workspaceId, asOf), asOf);
  }
});

test('kr-rep-statement: a void dated before the bill itself stands below zero until the bill, as 2000 does', () => {
  const t = setup();
  const vendorId = addVendor(t.ctx, 'Synthetica Druck AG', 'v-a');
  const { vendorBillId } = recordExpense(t.ctx, billInput(t, vendorId, { billDate: '2026-07-15', idempotencyKey: 'r' }));
  assert.equal(voidVendorBill(t.ctx, { vendorBillId, date: '2026-07-10', reason: 'doppelt', idempotencyKey: 'x' }).ok, true);
  for (const [asOf, open] of [['2026-07-09', 0], ['2026-07-12', -108100], ['2026-07-15', 0]]) {
    assert.equal(vendorStatement(t.ctx, { vendorId, asOf }).balanceByCurrency.CHF ?? 0, open, asOf);
    assert.equal(payablesBalance(t.store, t.workspaceId, asOf), open, asOf);
  }
});

const SETTLED = {
  payment: (t, vendorId, vendorBillId) => {
    const p = recordPayment(t.ctx, { direction: 'outgoing', date: '2026-07-05', amountMinor: 30000, bankAccountId: t.bankId, allocations: [{ vendorBillId, amountMinor: 30000 }], intent: PAYMENT_INTENTS.record, idempotencyKey: 'pay' });
    assert.equal(p.ok, true, JSON.stringify(p));
    return () => reversePayment(t.ctx, { paymentId: p.paymentId, date: '2026-07-15', intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'un' });
  },
  credit: (t, vendorId, vendorBillId) => {
    const c = createVendorCredit(t.ctx, { vendorId, creditDate: '2026-07-03', amountMinor: 30000, taxCode: 'none', expenseAccountId: t.acc('6500'), vendorReference: 'G-1', idempotencyKey: 'c' });
    assert.equal(postVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId, idempotencyKey: 'cp' }).ok, true);
    const a = applyVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId, applications: [{ vendorBillId, amountMinor: 30000 }], date: '2026-07-05', idempotencyKey: 'ca' });
    assert.equal(a.ok, true, JSON.stringify(a));
    const id = t.store.db.prepare('SELECT id FROM vendor_credit_application WHERE workspace_id = ?').get(t.workspaceId).id;
    return () => releaseVendorCreditApplication(t.ctx, { applicationId: id, date: '2026-07-15', reason: 'falsche Rechnung', idempotencyKey: 'un' });
  },
  prepayment: (t, vendorId, vendorBillId) => {
    assert.equal(createAccount(t.ctx, { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset', idempotencyKey: 'a' }).ok, true);
    const p = createSupplierPrepayment(t.ctx, { vendorId, amountMinor: 30000, date: '2026-07-03', bankAccountId: t.bankId, idempotencyKey: 'v' });
    const a = applySupplierPrepayment(t.ctx, { supplierPrepaymentId: p.supplierPrepaymentId, vendorBillId, amountMinor: 30000, date: '2026-07-05', idempotencyKey: 'va' });
    assert.equal(a.ok, true, JSON.stringify(a));
    return () => reverseEntry(t.ctx, { entryId: a.entryId, date: '2026-07-15', idempotencyKey: 'un' });
  },
};
for (const [kind, settle] of Object.entries(SETTLED)) {
  test(`kr-rep-statement: a carried-over bill part settled by a ${kind} and written off is gone; the settlement undone, it stands again, as 2000 does`, () => {
    const t = setup();
    const vendorId = addVendor(t.ctx, 'Synthetica Druck AG', 'v-a');
    // The opening entry holds the debt; the carried-over bill itself books nothing.
    assert.equal(postEntry(t.ctx, { date: '2026-01-01', source: 'manual', description: 'Eröffnung', lines: [{ account: t.acc('2970'), debit: 108100 }, { account: t.acc('2000'), credit: 108100 }], idempotencyKey: 'o' }).ok, true);
    const { vendorBillId } = createMigratedVendorBill(t.ctx, {
      vendorId, vendorReference: 'ALT-7', billDate: '2026-01-01', currency: 'CHF', netMinor: 108100, taxAmountMinor: 0, grossMinor: 108100, payableMinor: 108100,
      taxCode: 'none', expenseAccountId: t.acc('6500'), baseNetMinor: 108100, baseTaxMinor: 0, baseGrossMinor: 108100, basePayableMinor: 108100,
    });
    const undo = settle(t, vendorId, vendorBillId);
    const gone = writeOffMigratedVendorBill(t.ctx, { vendorBillId, offsetAccountId: t.acc('2970'), reason: 'verjährt', date: '2026-07-10', idempotencyKey: 'w' });
    assert.equal(gone.writtenOffBaseMinor, 78100, JSON.stringify(gone));
    const on = (asOf, open) => {
      const s = vendorStatement(t.ctx, { vendorId, asOf });
      assert.equal(s.balanceByCurrency.CHF ?? 0, open, `${asOf} statement`);
      assert.equal(payablesBalance(t.store, t.workspaceId, asOf), open, `${asOf} 2000`);
      const list = listVendorBills(t.ctx, { openAsOf: asOf });
      assert.deepEqual([list.asOf, list.reconciled], [asOf, true], `${asOf} list`);
      return s.items.filter((i) => i.kind === 'bill').map((i) => i.openMinor);
    };
    on('2026-07-02', 108100);
    on('2026-07-06', 78100);
    assert.deepEqual(on('2026-07-12', 0), []);
    const undone = undo();
    assert.equal(undone.ok, true, JSON.stringify(undone));
    on('2026-07-12', 0);
    assert.deepEqual(on('2026-07-15', kind === 'credit' ? 0 : 30000), [30000]);
  });
}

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

// --- D341 (bills-past), ERP errors 10 and 19 (23.12.2026) ----------------------------------------------------------

const pay = (t, key, extra) => {
  const r = recordPayment(t.ctx, { direction: 'outgoing', date: '2026-07-18', bankAccountId: t.bankId, intent: PAYMENT_INTENTS.record, idempotencyKey: key, ...extra });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const wayTies = (r) => r.totalMinor - r.openCreditMinor - r.notOnDayMinor - r.onAccountMinor + r.settlementDifferenceMinor + r.revaluationMinor === r.payablesBalanceMinor && r.reconciled;

test('bills-past: the aging of a past day holds the bills, amounts, ages and the ledger of that day', () => {
  const { t, a, b, b1, b2 } = world();
  pay(t, 'p1', { amountMinor: 54050, allocations: [{ vendorBillId: b2.vendorBillId, amountMinor: 54050 }] });
  pay(t, 'p2', { amountMinor: 8100, allocations: [{ vendorBillId: b1.vendorBillId, amountMinor: 8100 }] });
  const day = vendorAging(t.ctx, { asOf: '2026-06-15' });
  assert.equal(day.asOf, '2026-06-15');
  assert.deepEqual(day.vendors.map((v) => [v.vendorId, v.totalMinor, v.notDueMinor, v.buckets[day.bucketKeys[0]]]), [[a, 54050, 0, 54050]], 'only the June bill, 5 days late');
  assert.equal(day.payablesBalanceMinor, 54050);
  const july = vendorAging(t.ctx, { asOf: '2026-07-17' });
  assert.deepEqual(july.vendors.map((v) => [v.vendorId, v.totalMinor]), [[a, 162150], [b, 108100]], 'the day before the payments');
  const now = vendorAging(t.ctx, {});
  assert.deepEqual(now.vendors.map((v) => [v.vendorId, v.totalMinor]), [[b, 108100], [a, 100000]]);
  assert.deepEqual(vendorAging(t.ctx, { asOf: '2026-07-19' }).vendors, now.vendors, 'today asked as a day is today');
  for (const r of [day, july, now]) assert.ok(wayTies(r), JSON.stringify(r));
  assert.equal(vendorAging(t.ctx, { asOf: '2026-07-20' }).field, 'asOf');
  assert.equal(vendorAging(t.ctx, { asOf: 'gestern' }).field, 'asOf');
  assert.equal('onAccountMinor' in vendorAging(t.ctx, { vendorId: a }), false, 'one supplier names no figure of the whole book');
  assert.deepEqual(vendorAging(secondWorkspace(t).ctx, { asOf: '2026-07-17' }).vendors, []);
});

test('ERP errors 10 and 19: a credit and money on account: the statement ties to 2000 and the aging names the way', () => {
  const { t, a, b1 } = world();
  const c = createVendorCredit(t.ctx, { correctsBillId: b1.vendorBillId, creditDate: '2026-07-15', amountMinor: 10810, idempotencyKey: 'w-c' });
  assert.equal(postVendorCredit(t.ctx, { vendorCreditId: c.vendorCreditId, idempotencyKey: 'w-p' }).ok, true);
  pay(t, 'w1', { amountMinor: 90000, counterpartyId: a, counterpartyKind: 'supplier', onAccountMinor: 90000 });
  const back = pay(t, 'w2', { amountMinor: 700, counterpartyId: a, counterpartyKind: 'supplier', onAccountMinor: 700 });
  assert.equal(reversePayment(t.ctx, { paymentId: back.paymentId, date: '2026-07-19', intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'w3' }).ok, true);
  assert.equal(createAccount(t.ctx, { number: '1190', name: 'Anzahlungen an Lieferanten', type: 'asset', idempotencyKey: 'acc-1190' }).ok, true);
  const prepaid = createSupplierPrepayment(t.ctx, { vendorId: a, date: '2026-07-16', amountMinor: 120000, bankAccountId: t.bankId, idempotencyKey: 'w4' });
  assert.equal(prepaid.ok, true, JSON.stringify(prepaid));

  const r = vendorAging(t.ctx, {});
  assert.deepEqual([r.totalMinor, r.openCreditMinor, r.onAccountMinor, r.payablesBalanceMinor], [270250, 10810, 90000, 169440]);
  assert.ok(wayTies(r));
  const s = vendorStatement(t.ctx, { vendorId: a });
  assert.deepEqual(s.items.map((i) => [i.kind, i.openMinor]), [['bill', 54050], ['bill', 108100], ['credit', -10810], ['on_account', -90000]]);
  assert.deepEqual(s.balanceByCurrency, { CHF: 169440 - 108100 }, '2000 less the other supplier');
  assert.deepEqual(s.prepayments.map((p) => [p.date, p.openMinor]), [['2026-07-16', 120000]]);
  // A day earlier the reversed payment still counted, and before the 16th nothing was prepaid.
  assert.equal(vendorStatement(t.ctx, { vendorId: a, asOf: '2026-07-18' }).balanceByCurrency.CHF, 169440 - 108100 - 700);
  assert.deepEqual(vendorStatement(t.ctx, { vendorId: a, asOf: '2026-07-15' }).prepayments, []);
  // Set off against a bill, the Anzahlung is less by what was used, from that day on.
  assert.equal(applySupplierPrepayment(t.ctx, { supplierPrepaymentId: prepaid.supplierPrepaymentId, vendorBillId: b1.vendorBillId, amountMinor: 20000, date: '2026-07-19', idempotencyKey: 'w5' }).ok, true);
  assert.equal(vendorStatement(t.ctx, { vendorId: a }).prepayments[0].openMinor, 100000);
  assert.equal(vendorStatement(t.ctx, { vendorId: a, asOf: '2026-07-18' }).prepayments[0].openMinor, 120000);
});

test('money on account is only what sits on 2000: not the exchange difference of a euro bill, not the bank\'s charge', () => {
  const { t, b } = world();
  assert.equal(settingsSet(t.ctx, { key: 'payments.supplier_bank_charge', value: 'book', idempotencyKey: 'fee' }).ok, true);
  seedRate(t.ctx, { currency: 'EUR', rate: '0.95', asOf: '2026-07-01' });
  const euro = (ref) => recordExpense(t.ctx, billInput(t, b, { vendorReference: ref, currency: 'EUR', taxCode: 'none', amountMinor: 100000, idempotencyKey: ref }));
  const [x, y] = [euro('E-1'), euro('E-2')];
  seedRate(t.ctx, { currency: 'EUR', rate: '0.90', asOf: '2026-07-18' });
  pay(t, 'e1', { currency: 'EUR', amountMinor: 101500, allocations: [{ vendorBillId: x.vendorBillId, amountMinor: 100000, bankChargeMinor: 500 }], onAccountMinor: 1000 });
  assert.deepEqual([listVendorBills(t.ctx, {}).onAccountMinor, listVendorBills(t.ctx, {}).reconciled], [900, true], 'EUR 10.00 at 0.90');
  // Paid in francs, and a parked credit used later: the book still ties.
  pay(t, 'e2', { amountMinor: 45300, allocations: [{ vendorBillId: y.vendorBillId, amountMinor: 50000, bankChargeMinor: 300, paymentAmountMinor: 45300 }] });
  assert.deepEqual([listVendorBills(t.ctx, {}).onAccountMinor, listVendorBills(t.ctx, {}).reconciled], [900, true]);
  assert.ok(wayTies(vendorAging(t.ctx, {})));
});

test('money the supplier sent back is no longer on account, in the list, the aging and the statement', () => {
  const { t, a } = world();
  const before = vendorStatement(t.ctx, { vendorId: a }).balanceByCurrency.CHF;
  pay(t, 'b1', { date: '2026-07-10', amountMinor: 30000, counterpartyId: a, counterpartyKind: 'supplier', onAccountMinor: 30000 });
  const got = pay(t, 'b2', { date: '2026-07-14', direction: 'incoming', amountMinor: 20000, counterpartyId: a, counterpartyKind: 'supplier', onAccountMinor: 20000 });
  assert.equal(got.ok, true, JSON.stringify(got));
  const open = (asOf) => [vendorAging(t.ctx, { asOf }).onAccountMinor, vendorStatement(t.ctx, { vendorId: a, asOf }).balanceByCurrency.CHF - before];
  assert.deepEqual(open('2026-07-19'), [10000, -10000]);
  assert.deepEqual(open('2026-07-14'), [10000, -10000]);
  assert.equal(vendorAging(t.ctx, { asOf: '2026-07-13' }).onAccountMinor, 30000, 'the day before it came back');
  for (const day of ['2026-07-13', '2026-07-19']) assert.ok(wayTies(vendorAging(t.ctx, { asOf: day })), day);
  // The bank line that nets the rest writes the pair down: it counts once, not twice.
  const rest = pay(t, 'b3', { date: '2026-07-16', direction: 'incoming', amountMinor: 10000, counterpartyId: a, counterpartyKind: 'supplier', onAccountMinor: 10000 });
  recordRefundNetting(t.ctx, rest.paymentId, [{ paymentId: t.store.db.prepare("SELECT id FROM payment WHERE direction = 'outgoing' AND amount_minor = 30000").get().id, cashMinor: 10000 }]);
  assert.deepEqual(open('2026-07-19'), [0, 0]);
  assert.ok(wayTies(vendorAging(t.ctx, {})));
});

test('a past day names what the ledger holds beside its bills: a payment reversed later, a bill dated later', () => {
  const { t, a, b2 } = world();
  const paid = { amountMinor: 54050, allocations: [{ vendorBillId: b2.vendorBillId, amountMinor: 54050 }] };
  const first = pay(t, 'd1', { ...paid, date: '2026-07-10' });
  assert.equal(reversePayment(t.ctx, { paymentId: first.paymentId, date: '2026-07-19', intent: PAYMENT_INTENTS.reverse, idempotencyKey: 'd2' }).ok, true);
  assert.equal(pay(t, 'd3', { ...paid, date: '2026-07-10' }).ok, true);
  const day = vendorAging(t.ctx, { asOf: '2026-07-18' });
  assert.equal(day.notOnDayMinor, 54050, 'both payments are on 2000 that day');
  assert.ok(wayTies(day), JSON.stringify(day));
  assert.ok(vendorStatement(t.ctx, { vendorId: a, asOf: '2026-07-18' }).items.some((i) => i.id === b2.vendorBillId && i.openMinor === -54050));
  assert.equal(vendorStatement(t.ctx, { vendorId: a }).items.some((i) => i.id === b2.vendorBillId), false, 'today it is even');

  // Money of the 10th set off against a bill of the 17th is still on account on the 15th, where the bill does not count yet.
  const parked = pay(t, 'd4', { date: '2026-07-10', amountMinor: 20000, counterpartyId: a, counterpartyKind: 'supplier', onAccountMinor: 20000 });
  assert.ok(wayTies(vendorAging(t.ctx, { asOf: '2026-07-15' })));
  const late = recordExpense(t.ctx, billInput(t, a, { vendorReference: 'L-17', billDate: '2026-07-17', dueDate: '2026-08-16', taxCode: 'none', amountMinor: 20000, idempotencyKey: 'd5' }));
  assert.equal(allocatePayment(t.ctx, { paymentId: parked.paymentId, intent: PAYMENT_INTENTS.allocate, allocations: [{ vendorBillId: late.vendorBillId, amountMinor: 20000 }], idempotencyKey: 'd6' }).ok, true);
  assert.ok(wayTies(vendorAging(t.ctx, { asOf: '2026-07-15' })));
  assert.equal(vendorAging(t.ctx, {}).onAccountMinor, 0);

  recordExpense(t.ctx, billInput(t, a, { vendorReference: 'L-8', billDate: '2026-08-01', dueDate: '2026-08-31', taxCode: 'none', amountMinor: 7000, idempotencyKey: 'd7' }));
  const now = vendorAging(t.ctx, {});
  assert.equal(now.notOnDayMinor, 7000, 'a bill dated next month is owed and not on 2000 yet');
  assert.ok(wayTies(now), JSON.stringify(now));
});

test('an Anzahlung voided later is open on the day before, and an age is of the day asked', () => {
  const { t, a } = world();
  assert.equal(createAccount(t.ctx, { number: '1190', name: 'Anzahlungen an Lieferanten', type: 'asset', idempotencyKey: 'acc-1190' }).ok, true);
  const p = createSupplierPrepayment(t.ctx, { vendorId: a, date: '2026-07-10', amountMinor: 5000, bankAccountId: t.bankId, idempotencyKey: 'vp' });
  const gone = voidSupplierPrepayment(t.ctx, { supplierPrepaymentId: p.supplierPrepaymentId, date: '2026-07-19', idempotencyKey: 'vpx' });
  assert.equal(gone.ok, true, JSON.stringify(gone));
  const open = (asOf) => vendorStatement(t.ctx, { vendorId: a, asOf }).prepayments.map((x) => x.openMinor);
  assert.deepEqual([open('2026-07-18'), open('2026-07-19')], [[5000], []]);
  // The June bill (due 10.06.) is 39 days late today and 5 days late on 15.06.
  const [d1, d2] = ['2026-06-15', '2026-07-19'].map((asOf) => vendorAging(t.ctx, { asOf }));
  assert.deepEqual([d1, d2].map((d) => d.bucketKeys.filter((k) => d.columnTotals.buckets[k] > 0)), [[d1.bucketKeys[0]], [d1.bucketKeys[1]]]);
});

test('on account and the past day stay inside the company', () => {
  const { t, a } = world();
  pay(t, 'h1', { amountMinor: 500, counterpartyId: a, counterpartyKind: 'supplier', onAccountMinor: 500 });
  const other = secondWorkspace(t).ctx;
  const r = vendorAging(other, { asOf: '2026-07-19' });
  assert.deepEqual([r.onAccountMinor, r.notOnDayMinor, r.payablesBalanceMinor, r.totalMinor], [0, 0, 0, 0]);
});

test('a supplier refund that was reversed no longer uses the credit: the statement ties to 2000 on both days', () => {
  const t = setup();
  const a = addVendor(t.ctx, 'Seilerei Morgentau GmbH');
  const draft = createVendorCredit(t.ctx, { vendorId: a, creditDate: '2026-07-01', amountMinor: 10810, taxCode: 'VST-M', expenseAccountId: t.acc('6500'), idempotencyKey: 'rc' });
  assert.equal(postVendorCredit(t.ctx, { vendorCreditId: draft.vendorCreditId, idempotencyKey: 'rp' }).ok, true);
  const refund = refundVendorCredit(t.ctx, { vendorCreditId: draft.vendorCreditId, amountMinor: 10810, date: '2026-07-05', bankAccountId: t.bankId, idempotencyKey: 'rr' });
  assert.equal(refund.ok, true, JSON.stringify(refund));
  assert.equal(reverseEntry(t.ctx, { entryId: refund.entryId, date: '2026-07-09', idempotencyKey: 'rv' }).ok, true);
  const open = (asOf) => vendorStatement(t.ctx, { vendorId: a, ...(asOf ? { asOf } : {}) }).items.map((i) => i.openMinor);
  assert.deepEqual([open('2026-07-07'), open()], [[], [-10810]]);
  assert.equal(vendorAging(t.ctx, {}).payablesBalanceMinor, -10810);
});
