/**
 * D342 point 9 (bills-parts, A17 US-A17.36): one booked bill due in several parts. The posting never moves, the parts
 * say when what is open falls due, and whatever settles the bill closes the part due first.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { addVendor, billInput, payablesBalance, secondWorkspace, setup } from './support.mjs';
import { world as bankWorld, must, SAVINGS_IBAN } from '../banking/bank-inbox-support.mjs';
import { settingsSet } from '../../dist/core/settings/settings.js';
import { createContact } from '../../dist/core/sales/index.js';
import { recordPayment, reversePayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { createPaymentBatch, generatePain001, markBatchPaid, setCreditorBankProfile } from '../../dist/core/banking/index.js';
import { changeVendorBillDueDate, createVendorBill, getVendorBill, getVendorBillHistory, listVendorBills, recordExpense, vendorAging, voidVendorBill } from '../../dist/core/purchase/index.js';
import { listVendorBillParts, setVendorBillParts } from '../../dist/core/purchase/billParts.js';
import { payableSelection } from '../../dist/core/purchase/payableSelection.js';

let n = 0;
const key = () => `k${(n += 1)}`;
const THREE = [['2026-07-20', 40000], ['2026-08-20', 40000], ['2026-09-20', 28100]].map(([dueDate, amountMinor]) => ({ dueDate, amountMinor }));

function world(on = true) {
  const t = bankWorld();
  if (on) must(settingsSet(t.ctx, { key: 'bills.parts', value: 'on', idempotencyKey: key() }));
  const vendorId = must(createContact(t.ctx, { partyRole: 'vendor', name: 'Glockengiesserei Lindental', idempotencyKey: key() })).contact.id;
  must(setCreditorBankProfile(t.ctx, { vendorId, iban: SAVINGS_IBAN, idempotencyKey: key() }));
  const acc = (number) => t.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(t.workspaceId, number).id;
  const input = (extra = {}) => ({ vendorId, vendorReference: key(), billDate: '2026-07-01', dueDate: '2026-07-20', amountMinor: 108100, taxCode: 'VST-M', expenseAccountId: acc('6500'), idempotencyKey: key(), ...extra });
  const bill = (extra) => must(recordExpense(t.ctx, input(extra))).vendorBillId;
  const split = (vendorBillId, parts = THREE, extra = {}) => setVendorBillParts(t.ctx, { vendorBillId, parts, idempotencyKey: key(), ...extra });
  const pay = (vendorBillId, amountMinor) =>
    must(recordPayment(t.ctx, {
      direction: 'outgoing', counterpartyKind: 'supplier', counterpartyId: vendorId, date: '2026-07-15', currency: 'CHF', amountMinor, method: 'transfer', bankAccountId: acc('1020'),
      allocations: [{ targetKind: 'vendor_bill', targetId: vendorBillId, amountMinor }], idempotencyKey: key(), intent: PAYMENT_INTENTS.record,
    }));
  const view = (id) => must(getVendorBill(t.ctx, { vendorBillId: id })).vendorBill;
  const rows = () => t.store.db.prepare('SELECT (SELECT COUNT(*) FROM vendor_bill_parts) AS parts, (SELECT COUNT(*) FROM journal_entry) AS entries, (SELECT COUNT(*) FROM audit_log) AS log').get();
  return { ...t, vendorId, input, bill, split, pay, view, rows, open: (id) => (view(id).parts ?? []).map((p) => p.openMinor), owed: () => payablesBalance(t.store, t.workspaceId) };
}

test('off (default): refused by the name of the setting, the bill says nothing of parts, and nothing is written', () => {
  const w = world(false);
  const id = w.bill();
  const before = w.rows();
  const r = w.split(id);
  assert.deepEqual([r.error, r.setting], ['parts_off', 'bills.parts']);
  assert.deepEqual([w.view(id).parts, w.view(id).nextDueDate, w.view(id).partsChange], [undefined, undefined, undefined]);
  assert.deepEqual(w.rows(), before);
});

test('three parts: no posting moves, a payment closes the part due first, and a reversed one opens it again', () => {
  const w = world();
  const id = w.bill();
  const { entries } = w.rows();
  const sent = { reason: 'vereinbart', idempotencyKey: 'once' };
  const first = must(w.split(id, THREE, sent));
  assert.equal(w.rows().entries, entries);
  assert.equal(w.owed(), 108100);
  const after = w.rows();
  assert.deepEqual(must(w.split(id, THREE, sent)), first, 'the same key replays');
  assert.deepEqual(w.rows(), after, 'and writes nothing');
  assert.deepEqual([w.open(id), w.view(id).nextDueDate], [[40000, 40000, 28100], '2026-07-20']);
  const paid = w.pay(id, 50000);
  assert.deepEqual([w.open(id), w.view(id).nextDueDate, w.view(id).openMinor], [[0, 30000, 28100], '2026-08-20', 58100]);
  must(reversePayment(w.ctx, { paymentId: paid.paymentId, idempotencyKey: key(), intent: PAYMENT_INTENTS.reverse }));
  assert.deepEqual([w.open(id), w.view(id).nextDueDate], [[40000, 40000, 28100], '2026-07-20']);
});

test('partly paid, then made equal in the row: the first part holds what is paid, every part is open for the same', () => {
  const w = world();
  const id = w.bill();
  w.pay(id, 18100);
  // As `equalParts` of the Studio sends it: 900.00 open in three, 181.00 settled.
  const equal = [['2026-07-20', 18100 + 30000], ['2026-08-20', 30000], ['2026-09-20', 30000]].map(([dueDate, amountMinor]) => ({ dueDate, amountMinor }));
  must(w.split(id, equal));
  assert.deepEqual([w.open(id), w.view(id).openMinor, w.owed()], [[30000, 30000, 30000], 90000, 90000]);
  // The open amount alone is refused, and nothing is written.
  const before = w.rows();
  const r = w.split(id, equal.map((p) => ({ ...p, amountMinor: 30000 })));
  assert.deepEqual([r.error, r.reason, r.expectedMinor], ['invalid_input', 'not_the_amount_owed', 108100]);
  assert.deepEqual(w.rows(), before);
  must(w.split(id, []));
  assert.equal(w.view(id).parts, undefined);
});

test('the history names every agreement with its parts and its reason', () => {
  const t = setup();
  must(settingsSet(t.ctx, { key: 'bills.parts', value: 'on', idempotencyKey: key() }));
  const id = must(recordExpense(t.ctx, billInput(t, addVendor(t.ctx), { billDate: '2026-07-01', amountMinor: 108100 }))).vendorBillId;
  const two = [{ dueDate: '2026-08-01', amountMinor: 100 }, { dueDate: '2026-10-01', amountMinor: 108000 }];
  must(setVendorBillParts(t.ctx, { vendorBillId: id, parts: THREE, reason: 'vereinbart', idempotencyKey: key() }));
  must(setVendorBillParts(t.ctx, { vendorBillId: id, parts: two, idempotencyKey: key() }));
  const told = must(getVendorBillHistory(t.ctx, { vendorBillId: id })).events.filter((e) => e.kind === 'set_parts');
  assert.deepEqual(told.map((e) => [e.label, e.detail]), [['Teilbeträge vereinbart', { parts: THREE, reason: 'vereinbart' }], ['Teilbeträge vereinbart', { parts: two, reason: null }]]);
});

test('the ageing puts each open part in its own column, and the columns still add up to account 2000', () => {
  const w = world();
  must(w.split(w.bill({ billDate: '2026-04-01', dueDate: '2026-04-30' }), [['2026-05-01', 40000], ['2026-07-01', 40000], ['2026-09-20', 28100]].map(([dueDate, amountMinor]) => ({ dueDate, amountMinor }))));
  const aging = must(vendorAging(w.ctx, {}));
  assert.deepEqual([aging.totalMinor, aging.columnTotals.notDueMinor, w.owed()], [108100, 28100, 108100]);
  assert.deepEqual(Object.values(aging.columnTotals.buckets).filter((m) => m !== 0), [40000, 40000]);
  const list = must(listVendorBills(w.ctx, {}));
  assert.deepEqual([list.baseTotalOpenMinor, list.reconciled], [108100, true]);
});

test('what the parts must be: two or more, in order, none before the bill, together exactly what is owed', () => {
  const w = world();
  const id = w.bill();
  const before = w.rows();
  const wrong = [
    [THREE.slice(0, 1), 'parts'], [[THREE[1], THREE[0], THREE[2]], 'parts[1].dueDate'], [[THREE[0], THREE[0], THREE[2]], 'parts[1].dueDate'],
    [[{ dueDate: '2026-06-30', amountMinor: 40000 }, ...THREE.slice(1)], 'parts[0].dueDate'], [[THREE[0], THREE[1]], 'parts'],
    [[THREE[0], { dueDate: '2026-08-20', amountMinor: 68100.5 }], 'parts[1].amountMinor'], [[{ dueDate: '2026-07-20', amountMinor: 0 }, { dueDate: '2026-08-20', amountMinor: 108100 }], 'parts[0].amountMinor'],
    ['x', 'parts'], [[null, null], 'parts[0].dueDate'], [[{ dueDate: '2026-02-30', amountMinor: 1 }, THREE[1]], 'parts[0].dueDate'],
  ];
  for (const [parts, field] of wrong) {
    const r = w.split(id, parts);
    assert.deepEqual([r.error, r.field], ['invalid_input', field], JSON.stringify([parts, r]));
  }
  assert.deepEqual(w.rows(), before);
});

test('a draft, a voided, a paid bill and a bill in a run take none; a second workspace does not see it', () => {
  const w = world();
  assert.equal(w.split(must(createVendorBill(w.ctx, w.input())).vendorBillId).error, 'not_posted');
  const gone = w.bill();
  must(voidVendorBill(w.ctx, { vendorBillId: gone, idempotencyKey: key() }));
  assert.equal(w.split(gone).error, 'already_void');
  const paid = w.bill();
  w.pay(paid, 108100);
  assert.equal(w.split(paid).error, 'already_settled');
  const inRun = w.bill();
  must(createPaymentBatch(w.ctx, { bankAccountId: w.bankAccountId, itemIds: [inRun], executionDate: '2026-07-20', idempotencyKey: key() }));
  assert.equal(w.split(inRun).error, 'in_payment_run');
  assert.equal(w.view(inRun).partsChange, undefined);
  const other = secondWorkspace(w);
  assert.equal(setVendorBillParts(other.ctx ?? other, { vendorBillId: paid, parts: THREE, idempotencyKey: key() }).error, 'not_found');
  must(w.split(w.bill()));
  assert.throws(() => w.store.db.prepare("UPDATE vendor_bill_parts SET parts_json = '[]'").run(), /append|immutable|frozen/i);
});

test('the run: the selection asks for the parts due by its day, and the bill stays open for the rest', () => {
  const w = world();
  const id = w.bill();
  must(w.split(id));
  const asked = (dueBy) => must(listVendorBillParts(w.ctx, { dueBy })).bills[0]?.dueMinor;
  assert.deepEqual([asked('2026-07-01'), asked('2026-07-20'), asked('2026-08-31'), asked('2026-12-31')], [40000, 40000, 80000, 108100]);
  const item = must(payableSelection(w.ctx, {})).items.find((i) => i.billId === id);
  assert.deepEqual([item.amountMinor, item.openMinor, item.dueDate], [40000, 108100, '2026-07-20']);
  const run = must(createPaymentBatch(w.ctx, { bankAccountId: w.bankAccountId, items: [{ vendorBillId: id, amountMinor: item.amountMinor }], executionDate: '2026-07-20', idempotencyKey: key() }));
  must(generatePain001(w.ctx, { batchId: run.batchId, idempotencyKey: key() }));
  must(markBatchPaid(w.ctx, { batchId: run.batchId, confirmation: true, valueDate: '2026-07-20', idempotencyKey: key() }));
  assert.deepEqual([w.open(id), w.view(id).nextDueDate, w.owed()], [[0, 40000, 28100], '2026-08-20', 68100]);
});

test('changed, then one sum again, also after the company switched it off; its own due date moves only without parts', () => {
  const w = world();
  must(settingsSet(w.ctx, { key: 'bills.due_change', value: 'free', idempotencyKey: key() }));
  const id = w.bill();
  must(w.split(id));
  assert.equal(w.split(id).reason, 'nothing_to_change');
  assert.equal(changeVendorBillDueDate(w.ctx, { vendorBillId: id, dueDate: '2026-12-01', idempotencyKey: key() }).error, 'due_in_parts');
  must(w.split(id, [{ dueDate: '2026-08-01', amountMinor: 100 }, { dueDate: '2026-10-01', amountMinor: 108000 }]));
  assert.equal(w.view(id).nextDueDate, '2026-08-01');
  must(settingsSet(w.ctx, { key: 'bills.parts', value: 'off', idempotencyKey: key() }));
  assert.equal(w.split(id, THREE).error, 'parts_off');
  must(w.split(id, []));
  assert.deepEqual([w.view(id).parts, w.view(id).dueDate, w.rows().parts], [undefined, '2026-07-20', 3]);
  must(changeVendorBillDueDate(w.ctx, { vendorBillId: id, dueDate: '2026-12-01', idempotencyKey: key() }));
});

test('agreed anew on a later day: the open list of a past day reads the agreement that stood then', () => {
  const w = world();
  const id = w.bill();
  must(w.split(id)); // on 2026-07-19, first part due 2026-07-20
  const later = w.at('2026-07-25T12:00:00.000Z', { realPeriods: true });
  must(setVendorBillParts(later, { vendorBillId: id, parts: [{ dueDate: '2026-08-01', amountMinor: 100 }, { dueDate: '2026-10-01', amountMinor: 108000 }], idempotencyKey: key() }));
  const dueThen = (openAsOf) => {
    const row = must(listVendorBills(later, { openAsOf })).bills.find((b) => b.id === id);
    return row.dueDateAsOf ?? row.nextDueDate ?? row.dueDate;
  };
  assert.deepEqual(['2026-07-22', '2026-07-26'].map(dueThen), ['2026-07-20', '2026-08-01']);
});
